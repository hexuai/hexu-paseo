import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

type ParentBucket<T> = ReadonlyMap<string, T>;
type ParentShard<T> = ReadonlyMap<string, ParentBucket<T>>;
type ParentBranch<T> = readonly (ParentShard<T> | undefined)[];
type DescriptorBucket = ParentBucket<ProviderSubagentDescriptorPayload>;

export type ProviderDescriptors = ProviderChildIndex<ProviderSubagentDescriptorPayload>;

export function parentPrefix(serverId: string, parentAgentId: string): string {
  return `${serverId}\0${parentAgentId}\0`;
}

export function providerSubagentKey(
  serverId: string,
  parentAgentId: string,
  subagentId: string,
): string {
  return `${parentPrefix(serverId, parentAgentId)}${subagentId}`;
}

function parentPrefixFromKey(key: string): string {
  const separator = key.indexOf("\0", key.indexOf("\0") + 1);
  return key.slice(0, separator + 1);
}

function hashPrefix(prefix: string): number {
  let hash = 2166136261;
  for (let index = 0; index < prefix.length; index++) {
    hash = Math.imul(hash ^ prefix.charCodeAt(index), 16777619);
  }
  return hash ^ (hash >>> 16);
}

export class ProviderChildIndex<T> {
  constructor(private readonly branches: readonly (ParentBranch<T> | undefined)[] = []) {}

  get(prefix: string): ParentBucket<T> | undefined {
    const hash = hashPrefix(prefix);
    return this.branches[hash & 255]?.[(hash >>> 8) & 255]?.get(prefix);
  }

  withBucket(prefix: string, bucket: ParentBucket<T>): ProviderChildIndex<T> {
    const hash = hashPrefix(prefix);
    const branchIndex = hash & 255;
    const shardIndex = (hash >>> 8) & 255;
    const previous = this.branches[branchIndex]?.[shardIndex];
    if (bucket.size === 0 && !previous?.has(prefix)) return this;

    // shortcut: shard copies grow with collisions, split shards if profiling shows costly writes.
    const shard = new Map(previous);
    if (bucket.size > 0) shard.set(prefix, bucket);
    else shard.delete(prefix);
    const branch = this.branches[branchIndex]?.slice() ?? [];
    branch[shardIndex] = shard.size > 0 ? shard : undefined;
    const branches = this.branches.slice();
    branches[branchIndex] = branch;
    return new ProviderChildIndex(branches);
  }

  getItem(key: string): T | undefined {
    return this.get(parentPrefixFromKey(key))?.get(key);
  }

  withItem(key: string, item?: T): ProviderChildIndex<T> {
    const prefix = parentPrefixFromKey(key);
    const previous = this.get(prefix);
    if (previous?.get(key) === item) return this;
    const bucket = new Map(previous);
    if (item === undefined) bucket.delete(key);
    else bucket.set(key, item);
    return this.withBucket(prefix, bucket);
  }
}

export function getProviderSubagentDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderSubagentDescriptorPayload | undefined {
  return descriptors.getItem(key);
}

export function replaceProviderDescriptorBucket(
  descriptors: ProviderDescriptors,
  prefix: string,
  bucket: DescriptorBucket,
): ProviderDescriptors {
  return descriptors.withBucket(prefix, bucket);
}

export function updateProviderDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
  descriptor: ProviderSubagentDescriptorPayload,
): ProviderDescriptors {
  return descriptors.withItem(key, descriptor);
}

export function removeProviderDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderDescriptors {
  return descriptors.withItem(key);
}
