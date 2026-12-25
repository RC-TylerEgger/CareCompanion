/**
 * Connection decisions for the apps' LiveKit rooms. Kept free of React Native and LiveKit
 * so they can be tested here: the apps have no test runner of their own.
 */

/**
 * The token function closes an abandoned room after 5 s (`departureTimeout`), and the voice
 * agent is only dispatched when a room is created. Rejoining sooner lands in the old room
 * with no agent, so wait a little longer than that.
 */
export const REJOIN_DELAY_MS = 7_000;

export function rejoinWaitMs(leftRoomAt: number | null, now: number): number {
  return leftRoomAt === null ? 0 : Math.max(0, leftRoomAt + REJOIN_DELAY_MS - now);
}

/**
 * Tracks which room is the live one. A room that has been released is stale: its late
 * events (notably `Disconnected` after a deliberate disconnect) must not start a retry.
 */
export class CurrentRoom<Room> {
  private room: Room | null = null;
  private leftAt: number | null = null;

  get value(): Room | null {
    return this.room;
  }

  get leftRoomAt(): number | null {
    return this.leftAt;
  }

  adopt(room: Room): void {
    this.room = room;
  }

  isCurrent(room: Room): boolean {
    return this.room === room;
  }

  /**
   * Gives up `room` if it is still the current one. Returns false for a stale room, in
   * which case someone else already owns what happens next.
   */
  release(room: Room, now: number): boolean {
    if (!this.isCurrent(room)) {
      return false;
    }
    this.room = null;
    this.leftAt = now;
    return true;
  }
}

const FIRST_RETRY_DELAY_MS = 2_000;
export const MAX_RETRY_DELAY_MS = 30_000;

/** `attempt` counts the failures since the helper last said it was ready, starting at 0. */
export function retryDelayMs(attempt: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, FIRST_RETRY_DELAY_MS * 2 ** attempt);
}

/**
 * Rejects if `work` has not settled in time. React Native on Android has no network timeout,
 * so a stalled request would otherwise leave the patient waiting for ever. `work` itself is
 * not cancelled; its late result is ignored.
 */
export function withTimeout<Result>(work: Promise<Result>, timeoutMs: number): Promise<Result> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer after ${timeoutMs / 1_000} seconds.`)), timeoutMs);
    work.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Whether the caregiver should leave once the patient has gone: staying keeps the room open,
 * and the voice agent is only dispatched to a new room. Not while the caregiver's own phone
 * is reconnecting, because LiveKit then reports everyone as gone.
 */
export function leavesAfterPatient(input: { patientPresent: boolean; roomConnected: boolean }): boolean {
  return !input.patientPresent && input.roomConnected;
}

export type ConnectionFailure ='connection_lost' | 'not_paired' | 'microphone_refused';

/** Only a lost connection can fix itself. The others need a person to do something. */
export function retriesAutomatically(failure: ConnectionFailure): boolean {
  return failure === 'connection_lost';
}

/**
 * Whether coming back to the front should start a connection again. `permission` must come
 * from a check that never prompts, otherwise closing the prompt would reopen it forever.
 */
export function recoversOnForeground(input: { waitingForMicrophone: boolean; appState: string; permission: string }): boolean {
  return input.waitingForMicrophone && input.appState === 'active' && input.permission === 'granted';
}
