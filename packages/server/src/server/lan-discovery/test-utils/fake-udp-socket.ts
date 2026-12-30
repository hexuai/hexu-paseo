import { EventEmitter } from "node:events";

/** Records what discovery does with its socket. Nothing reaches the network. */
export class FakeUdpSocket extends EventEmitter {
  readonly groups: string[] = [];
  readonly sent: Array<Record<string, unknown>> = [];

  constructor(private readonly deliver?: (data: Buffer, from: FakeUdpSocket) => void) {
    super();
  }

  bind(): void {
    queueMicrotask(() => this.emit("listening"));
  }
  addMembership(group: string): void {
    this.groups.push(group);
  }
  send(data: Buffer): void {
    this.sent.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    this.deliver?.(data, this);
  }
  close(done?: () => void): void {
    done?.();
  }
  setMulticastTTL(): void {}
  setMulticastLoopback(): void {}
  setMulticastInterface(): void {}
}
