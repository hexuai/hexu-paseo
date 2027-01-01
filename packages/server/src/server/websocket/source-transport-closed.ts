export class SourceTransportClosedError extends Error {
  constructor() {
    super("Transport closed");
    this.name = "SourceTransportClosedError";
  }
}
