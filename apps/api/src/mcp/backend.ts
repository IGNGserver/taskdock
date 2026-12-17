import type { TaskDockMcpBackend, TaskDockMutationInput } from '@devtodo/mcp';
import { v2MutationSchema } from '@devtodo/contracts';
import type { V2TreeStore } from '../tree-store.js';

/**
 * Owner-scoped adapter from the MCP tool port onto TaskDock's existing v2
 * mutation/idempotency and read model. All mutations go through
 * applyMutationIdempotent so receipts, owner isolation, version checks, and
 * change-feed notifications match the REST API exactly.
 */
export class TreeMcpBackend implements TaskDockMcpBackend {
  constructor(private readonly tree: V2TreeStore) {}

  private async prepare(ownerId: string): Promise<void> {
    await this.tree.prepare?.(ownerId);
  }

  async listFolders(ownerId: string) {
    await this.prepare(ownerId);
    return this.tree.listFolders(ownerId);
  }

  async listTasks(ownerId: string, query?: string) {
    await this.prepare(ownerId);
    return this.tree.listTasks(ownerId, query);
  }

  async getTask(ownerId: string, id: string) {
    await this.prepare(ownerId);
    return this.tree.getTask(ownerId, id);
  }

  async getTaskDetails(ownerId: string, id: string) {
    await this.prepare(ownerId);
    return this.tree.getTaskDetails(ownerId, id);
  }

  async listTimePoints(ownerId: string, type?: 'DATE' | 'EVENT') {
    await this.prepare(ownerId);
    return this.tree.listTimePoints(ownerId, type);
  }

  async getTimePoint(ownerId: string, id: string) {
    await this.prepare(ownerId);
    return this.tree.getTimePoint(ownerId, id);
  }

  async applyMutation(ownerId: string, clientId: string, input: TaskDockMutationInput) {
    await this.prepare(ownerId);
    const mutation = v2MutationSchema.parse({
      mutationId: input.mutationId,
      command: input.command,
      entityId: input.entityId,
      baseVersion: input.baseVersion,
      occurredAt: new Date().toISOString(),
      payload: input.payload,
    });
    return this.tree.applyMutationIdempotent(ownerId, clientId, mutation);
  }
}
