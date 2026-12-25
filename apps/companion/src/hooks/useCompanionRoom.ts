import { AudioSession } from '@livekit/react-native';
import { permissions } from '@livekit/react-native-webrtc';
import { ConnectionState, type Participant, Room, RoomEvent } from 'livekit-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import {
  CurrentRoom,
  DATA_TOPIC,
  decodeAgentMessage,
  encodeDataMessage,
  isCaregiverIdentity,
  recoversOnForeground,
  rejoinWaitMs,
  retriesAutomatically,
  retryDelayMs,
  withTimeout,
} from '@care/shared';

import { NotPairedError, fetchPatientConnection } from '@/lib/connection';
import { FALLBACK_MESSAGES, speakFallback, stopFallbackSpeech } from '@/lib/speech-fallback';

export type AgentUiState = 'listening' | 'thinking' | 'speaking' | 'idle';

export interface ActiveCall {
  requestId: string;
  contactName: string;
}

export interface PendingContact {
  requestId: string;
  contactName: string;
  status: string;
}

export interface CompanionRoomState {
  status: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'not_paired' | 'microphone_refused' | 'ended';
  assistantName: string;
  caption: string;
  agentState: AgentUiState;
  call: ActiveCall | null;
  pendingContact: PendingContact | null;
  errorMessage: string | null;
}

const INITIAL_STATE: CompanionRoomState = {
  status: 'connecting',
  assistantName: 'Companion',
  caption: '',
  agentState: 'idle',
  call: null,
  pendingContact: null,
  errorMessage: null,
};

/** How long to wait for the server's room token before speaking and trying again. */
const TOKEN_TIMEOUT_MS = 20_000;
/** How long after joining the room we wait for the agent's `agent_ready` before treating it as missing. */
const AGENT_READY_TIMEOUT_MS = 25_000;

/**
 * Owns the LiveKit room for the patient: connects, publishes the microphone, reacts to
 * agent data messages, and reconnects with backoff. The UI only reads state and calls
 * `hangUp` / `retry`.
 */
export function useCompanionRoom(circleId: string): CompanionRoomState & { hangUp: () => void; retry: () => void } {
  const [state, setState] = useState<CompanionRoomState>(INITIAL_STATE);
  const rooms = useRef(new CurrentRoom<Room>());
  /** Bumped by every `connect()`, so an older one still awaiting something gives up. */
  const connectGeneration = useRef(0);
  const waitingForMicrophone = useRef(false);
  const retryAttempt = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentReadyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentReady = useRef(false);
  /** Set by the goodbye: connection events afterwards must not change the screen or retry. */
  const ended = useRef(false);
  const disposed = useRef(false);

  const update = useCallback((patch: Partial<CompanionRoomState>) => {
    setState((previous) => ({ ...previous, ...patch }));
  }, []);

  const clearAgentReadyTimer = useCallback(() => {
    if (agentReadyTimer.current) {
      clearTimeout(agentReadyTimer.current);
      agentReadyTimer.current = null;
    }
  }, []);

  const scheduleRetry = useCallback(
    (connect: () => Promise<void>) => {
      if (disposed.current) {
        return;
      }
      const delay = retryDelayMs(retryAttempt.current);
      retryAttempt.current += 1;
      // Never leave an older timer running: it would reconnect a second time.
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
      }
      retryTimer.current = setTimeout(() => void connect(), delay);
    },
    [],
  );

  const connect = useCallback(async () => {
    if (disposed.current) {
      return;
    }
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }

    const generation = ++connectGeneration.current;
    const superseded = () => disposed.current || generation !== connectGeneration.current;

    clearAgentReadyTimer();
    agentReady.current = false;
    ended.current = false;
    waitingForMicrophone.current = false;
    // Released before disconnecting, so the old room's `Disconnected` is ignored.
    const previous = rooms.current.value;
    if (previous) {
      rooms.current.release(previous, Date.now());
      await previous.disconnect().catch(() => undefined);
    }
    if (superseded()) {
      return;
    }
    update({ status: 'connecting', errorMessage: null, call: null, pendingContact: null, agentState: 'idle' });

    // Asked before joining: without a microphone there is nothing to join for.
    const microphoneGranted = await permissions.request({ name: 'microphone' }).catch(() => false);
    if (superseded()) {
      return;
    }
    if (!microphoneGranted) {
      waitingForMicrophone.current = true;
      update({ status: 'microphone_refused' });
      speakFallback(FALLBACK_MESSAGES.microphoneRefused);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, rejoinWaitMs(rooms.current.leftRoomAt, Date.now())));
    if (superseded()) {
      return;
    }

    let connection;
    try {
      connection = await withTimeout(fetchPatientConnection(circleId), TOKEN_TIMEOUT_MS);
    } catch (caught) {
      if (superseded()) {
        return;
      }
      const failure = caught instanceof NotPairedError ? 'not_paired' : 'connection_lost';
      update({
        status: failure === 'not_paired' ? 'not_paired' : 'error',
        errorMessage: caught instanceof Error ? caught.message : String(caught),
      });
      if (failure === 'not_paired') {
        speakFallback(FALLBACK_MESSAGES.notPaired);
      } else {
        speakFallback(retryAttempt.current === 0 ? FALLBACK_MESSAGES.trouble : FALLBACK_MESSAGES.offline);
      }
      if (retriesAutomatically(failure)) {
        scheduleRetry(connect);
      }
      return;
    }
    if (superseded()) {
      return;
    }

    const room = new Room({ adaptiveStream: false, dynacast: false });
    rooms.current.adopt(room);

    // The agent is dispatched when the room is created. If it never says hello, the
    // patient must not sit in front of a silent screen: speak, then reconnect.
    const handleAgentMissing = () => {
      if (disposed.current || !rooms.current.isCurrent(room) || agentReady.current) {
        return;
      }
      update({ status: 'error', errorMessage: 'The helper did not start.', agentState: 'idle' });
      speakFallback(FALLBACK_MESSAGES.agentMissing);
      scheduleRetry(connect);
    };

    // Every handler first checks that this room is still the live one.
    room
      .on(RoomEvent.Connected, () => {
        if (!rooms.current.isCurrent(room)) {
          return;
        }
        stopFallbackSpeech();
        update({ status: 'connected' });
        clearAgentReadyTimer();
        agentReadyTimer.current = setTimeout(handleAgentMissing, AGENT_READY_TIMEOUT_MS);
      })
      .on(RoomEvent.Reconnecting, () => {
        if (rooms.current.isCurrent(room) && !ended.current) {
          update({ status: 'reconnecting' });
        }
      })
      .on(RoomEvent.Reconnected, () => {
        if (rooms.current.isCurrent(room) && !ended.current) {
          update({ status: 'connected' });
        }
      })
      .on(RoomEvent.Disconnected, () => {
        if (disposed.current || !rooms.current.release(room, Date.now())) {
          return;
        }
        clearAgentReadyTimer();
        // After a goodbye the room is only released: "Talk to me" stays, nothing restarts.
        if (ended.current) {
          return;
        }
        update({ status: 'error', call: null, agentState: 'idle' });
        speakFallback(FALLBACK_MESSAGES.trouble);
        scheduleRetry(connect);
      })
      .on(RoomEvent.ParticipantDisconnected, (participant: Participant) => {
        // Family members come and go; the agent leaving mid-conversation is a failure.
        if (!rooms.current.isCurrent(room)) {
          return;
        }
        if (disposed.current || isCaregiverIdentity(participant.identity) || !agentReady.current) {
          return;
        }
        agentReady.current = false;
        handleAgentMissing();
      })
      .on(RoomEvent.DataReceived, (payload: Uint8Array, _participant?: Participant, _kind?: unknown, topic?: string) => {
        if (!rooms.current.isCurrent(room) || topic !== DATA_TOPIC) {
          return;
        }
        const message = decodeAgentMessage(payload);
        if (!message) {
          return;
        }
        switch (message.type) {
          case 'agent_ready':
            // Only now is the conversation working, so only now does the back-off start over.
            retryAttempt.current = 0;
            agentReady.current = true;
            clearAgentReadyTimer();
            stopFallbackSpeech();
            update({ assistantName: message.assistantName, errorMessage: null });
            break;
          case 'caption':
            update({ caption: message.text });
            break;
          case 'agent_state':
            update({ agentState: message.state });
            break;
          case 'contact_request_status':
            update({
              pendingContact:
                message.status === 'pending' || message.status === 'accepted'
                  ? { requestId: message.requestId, contactName: message.contactName, status: message.status }
                  : null,
            });
            break;
          case 'call_started':
            update({ call: { requestId: message.requestId, contactName: message.contactName }, pendingContact: null });
            break;
          case 'call_ended':
            update({ call: null });
            break;
          case 'session_ending':
            // A deliberate goodbye: the agent leaving afterwards is not a failure.
            // Stay in the room: the goodbye is still playing.
            ended.current = true;
            agentReady.current = false;
            clearAgentReadyTimer();
            update({ status: 'ended' });
            break;
        }
      });

    try {
      await AudioSession.startAudioSession();
      await room.connect(connection.url, connection.token);
      await room.localParticipant.setMicrophoneEnabled(true);
    } catch (caught) {
      // A stale room was already dealt with, either by `Disconnected` or a newer connect.
      if (!rooms.current.release(room, Date.now())) {
        return;
      }
      clearAgentReadyTimer();
      void room.disconnect().catch(() => undefined);
      update({ status: 'error', errorMessage: caught instanceof Error ? caught.message : String(caught) });
      speakFallback(FALLBACK_MESSAGES.trouble);
      scheduleRetry(connect);
    }
  }, [circleId, clearAgentReadyTimer, scheduleRetry, update]);

  useEffect(() => {
    disposed.current = false;
    void AudioSession.configureAudio({
      android: { preferredOutputList: ['speaker'], audioTypeOptions: { manageAudioFocus: true } },
      ios: { defaultOutput: 'speaker' },
    });
    void connect();

    // Recovers once someone has turned the microphone on in the phone's settings. `query`
    // never prompts, so this cannot loop.
    const appStateSubscription = AppState.addEventListener('change', (appState) => {
      if (!waitingForMicrophone.current) {
        return;
      }
      void permissions.query({ name: 'microphone' }).then((permission: unknown) => {
        const input = { waitingForMicrophone: waitingForMicrophone.current, appState, permission: String(permission) };
        if (!disposed.current && recoversOnForeground(input)) {
          void connect();
        }
      });
    });

    return () => {
      appStateSubscription.remove();
      disposed.current = true;
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
      }
      if (agentReadyTimer.current) {
        clearTimeout(agentReadyTimer.current);
      }
      const room = rooms.current.value;
      if (room) {
        rooms.current.release(room, Date.now());
        void room.disconnect();
      }
      void AudioSession.stopAudioSession();
      stopFallbackSpeech();
    };
  }, [connect]);

  const hangUp = useCallback(() => {
    const room = rooms.current.value;
    const call = state.call;
    if (!room || !call || room.state !== ConnectionState.Connected) {
      return;
    }
    void room.localParticipant.publishData(encodeDataMessage({ type: 'hang_up', requestId: call.requestId }), {
      reliable: true,
      topic: DATA_TOPIC,
    });
  }, [state.call]);

  const retry = useCallback(() => {
    retryAttempt.current = 0;
    // Rejoining takes a few seconds; the tap must not be answered with silence.
    speakFallback(FALLBACK_MESSAGES.connecting);
    void connect();
  }, [connect]);

  return { ...state, hangUp, retry };
}
