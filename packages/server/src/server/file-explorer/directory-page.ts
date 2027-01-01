import type {
  FileExplorerDirectoryPageRequest,
  FileExplorerPageCursor,
} from "@getpaseo/protocol/messages";
import type { FileExplorerEntry } from "./service.js";

export class DirectoryPage {
  private readonly entries: FileExplorerEntry[] = [];
  private readonly limit: number;
  private readonly after: FileExplorerPageCursor | undefined;

  constructor(
    { limit, after }: FileExplorerDirectoryPageRequest,
    private readonly compareOrder: (
      left: FileExplorerPageCursor,
      right: FileExplorerPageCursor,
    ) => number,
  ) {
    this.limit = limit;
    this.after = after;
  }

  private compare(left: FileExplorerPageCursor, right: FileExplorerPageCursor): number {
    // Names can collate equally, but exact directory child names are unique.
    return (
      this.compareOrder(left, right) ||
      (left.name < right.name ? -1 : Number(left.name !== right.name))
    );
  }

  add(entry: FileExplorerEntry): void {
    if (this.after && this.compare(entry, this.after) <= 0) return;
    const heap = this.entries;
    if (heap.length <= this.limit) {
      heap.push(entry);
      // Only a full page needs a heap. Build it bottom-up in linear time.
      if (heap.length > this.limit) {
        for (let index = Math.floor(heap.length / 2) - 1; index >= 0; index--) {
          this.siftDown(index, heap[index]!);
        }
      }
      return;
    }

    if (this.compare(entry, heap[0]!) < 0) this.siftDown(0, entry);
  }

  private siftDown(index: number, entry: FileExplorerEntry): void {
    const heap = this.entries;
    while (index * 2 + 1 < heap.length) {
      const left = index * 2 + 1;
      const right = left + 1;
      const child =
        right < heap.length && this.compare(heap[right]!, heap[left]!) > 0 ? right : left;
      if (this.compare(entry, heap[child]!) >= 0) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = entry;
  }

  finish(): { entries: FileExplorerEntry[]; next: FileExplorerPageCursor | null } {
    const entries = this.entries.sort((left, right) => this.compare(left, right));
    if (entries.length <= this.limit) return { entries, next: null };

    entries.pop();
    const { name, kind, size, modifiedAt } = entries.at(-1)!;
    return { entries, next: { name, kind, size, modifiedAt } };
  }
}
