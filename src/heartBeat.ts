export class HeartBeat {
  private _key: string;
  private _heartBeatIntervalTime: number;
  private _heartBeatDetectIntervalTime: number;
  private _heartBeatIntervalId: null | ReturnType<typeof setTimeout> = null;
  private _heartBeatDetectIntervalId: null | ReturnType<typeof setTimeout> =
    null;
  constructor({
    key,
    heartBeatIntervalTime = 1000,
    heartBeatDetectIntervalTime = 1000 * 2,
  }: {
    key: string;
    heartBeatIntervalTime?: number;
    heartBeatDetectIntervalTime?: number;
  }) {
    this._key = key;
    this._heartBeatIntervalTime = heartBeatIntervalTime;
    this._heartBeatDetectIntervalTime = heartBeatDetectIntervalTime;
  }

  // 首次写入成功后才注册监听和定时器，存储受限时可在下一次申请中重试。
  // Install the listener and timers after the first heartbeat write succeeds so a later
  // request can retry if storage was unavailable.
  start() {
    this._setLocalTime();
    window.addEventListener("pagehide", (event) => {
      if (!event.persisted) {
        this.destroy();
      }
    });
    this._heartBeatIntervalId = setInterval(() => {
      if (typeof window !== "undefined") {
        this._setLocalTime();
      } else {
        this.destroy();
      }
    }, this._heartBeatIntervalTime);
  }

  destroy() {
    if (this._heartBeatIntervalId) {
      clearInterval(this._heartBeatIntervalId);
    }
    if (this._heartBeatDetectIntervalId) {
      clearInterval(this._heartBeatDetectIntervalId);
    }
  }

  private _setLocalTime() {
    window.localStorage.setItem(this._key, Date.now().toString());
  }

  detect(cb: () => void) {
    this._heartBeatDetectIntervalId = setInterval(() => {
      if (typeof window !== "undefined") {
        cb();
      } else {
        this.destroy();
      }
    }, this._heartBeatDetectIntervalTime);
  }
}
