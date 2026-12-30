import { join } from "node:path";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage, agentStorageSchema } from "../agent/agent-storage.js";
import { openDaemonDatabase } from "../database/index.js";

export async function withPersistedAgentStorage<T>(
  home: string,
  read: (storage: AgentStorage) => Promise<T>,
): Promise<T> {
  const logger = createTestLogger();
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [agentStorageSchema],
  });
  try {
    return await read(new AgentStorage(join(home, "agents"), logger, { database }));
  } finally {
    database.close();
  }
}
