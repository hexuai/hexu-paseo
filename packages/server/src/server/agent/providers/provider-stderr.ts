const TAIL_LENGTH = 8192;

// Allow up to 2 KiB of extra ASCII logs between trims so short writes don't
// repeatedly copy the entire tail. Diagnostics always see the exact suffix.
export class ProviderStderr {
  private text = "";

  append(chunk: Buffer | string): void {
    const incoming = chunk.toString();
    if (incoming.length >= TAIL_LENGTH) {
      this.text = incoming.slice(-TAIL_LENGTH);
      return;
    }
    this.text += incoming;
    if (this.text.length >= TAIL_LENGTH + 2048) this.text = this.read();
  }

  read(): string {
    return this.text.slice(-TAIL_LENGTH);
  }
}
