const OriginalDate = globalThis.Date;
const originalNow = OriginalDate.now.bind(OriginalDate);

export type ClockState = {
  installed: boolean;
  frozen: boolean;
  offsetMs: number;
  nowMs: number;
  realNowMs: number;
  iso: string;
};

let installed = false;
let frozen = false;
let offsetMs = 0;
let frozenAtMs = 0;

export function realNow(): number {
  return originalNow();
}

function virtualNow(): number {
  return frozen ? frozenAtMs : originalNow() + offsetMs;
}

function VirtualDate(this: unknown, ...args: unknown[]): unknown {
  if (!new.target) {
    return new OriginalDate(virtualNow()).toString();
  }
  const ctorArgs = args.length === 0 ? [virtualNow()] : args;
  return Reflect.construct(OriginalDate, ctorArgs, new.target);
}

VirtualDate.prototype = OriginalDate.prototype;
Object.setPrototypeOf(VirtualDate, OriginalDate);
VirtualDate.now = () => virtualNow();
VirtualDate.UTC = OriginalDate.UTC.bind(OriginalDate);
VirtualDate.parse = OriginalDate.parse.bind(OriginalDate);

export function getClockState(): ClockState {
  const nowMs = virtualNow();
  const realNowMs = originalNow();
  return {
    installed,
    frozen,
    offsetMs,
    nowMs,
    realNowMs,
    iso: new OriginalDate(nowMs).toISOString()
  };
}

export function installVirtualClock(): ClockState {
  if (!installed) {
    globalThis.Date = VirtualDate as unknown as DateConstructor;
    installed = true;
  }
  return getClockState();
}

export function advanceClock(deltaMs: number): ClockState {
  if (!Number.isFinite(deltaMs)) {
    throw new Error("deltaMs must be a finite number");
  }
  const delta = Math.trunc(deltaMs);
  if (frozen) {
    frozenAtMs += delta;
    offsetMs = frozenAtMs - originalNow();
  } else {
    offsetMs += delta;
  }
  return getClockState();
}

export function setClockOffset(newOffsetMs: number): ClockState {
  if (!Number.isFinite(newOffsetMs)) {
    throw new Error("offsetMs must be a finite number");
  }
  offsetMs = Math.trunc(newOffsetMs);
  if (frozen) {
    frozenAtMs = originalNow() + offsetMs;
  }
  return getClockState();
}

export function setClockNow(epochMs: number): ClockState {
  if (!Number.isFinite(epochMs)) {
    throw new Error("epochMs must be a finite number");
  }
  const target = Math.trunc(epochMs);
  if (frozen) {
    frozenAtMs = target;
  }
  offsetMs = target - originalNow();
  return getClockState();
}

export function freezeClock(epochMs?: number): ClockState {
  if (epochMs !== undefined && !Number.isFinite(epochMs)) {
    throw new Error("epochMs must be a finite number");
  }
  const target = epochMs !== undefined ? Math.trunc(epochMs) : virtualNow();
  frozen = true;
  frozenAtMs = target;
  offsetMs = target - originalNow();
  return getClockState();
}

export function unfreezeClock(): ClockState {
  if (frozen) {
    offsetMs = frozenAtMs - originalNow();
    frozen = false;
  }
  return getClockState();
}

export function resetClock(): ClockState {
  frozen = false;
  offsetMs = 0;
  frozenAtMs = 0;
  return getClockState();
}

export function restoreClockState(state: Partial<Pick<ClockState, "frozen" | "offsetMs" | "nowMs">>): ClockState {
  if (state.frozen) {
    const target = Number.isFinite(state.nowMs)
      ? Math.trunc(state.nowMs as number)
      : originalNow() + (Number.isFinite(state.offsetMs) ? Math.trunc(state.offsetMs as number) : 0);
    return freezeClock(target);
  }
  frozen = false;
  if (Number.isFinite(state.offsetMs)) {
    offsetMs = Math.trunc(state.offsetMs as number);
  } else if (Number.isFinite(state.nowMs)) {
    offsetMs = Math.trunc(state.nowMs as number) - originalNow();
  } else {
    offsetMs = 0;
  }
  return getClockState();
}
