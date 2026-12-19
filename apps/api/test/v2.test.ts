import { describe, expect, it } from 'vitest';

import { uuidv7 } from '@devtodo/contracts';
import { buildServer } from '../src/server.js';
import { MemoryStore } from '../src/store.js';

async function boot() {
  const token = `v2-bootstrap-${uuidv7()}`;
  const { app, store } = await buildServer({
    store: new MemoryStore(),
    config: { webRoot: '/tmp/devtodo-no-web', bootstrapToken: token },
  });
  await app.inject({
    method: 'POST',
    url: '/api/v1/bootstrap',
    payload: { token, username: 'v2-owner', password: 'correct horse battery staple' },
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'v2-owner', password: 'correct horse battery staple' },
  });
  return {
    app,
    store,
    accessToken: (login.json() as { accessToken: string }).accessToken,
  };
}

describe('TaskDock v2 API and sync protocol', () => {
  it('searches task notes and returns readable placement context in task details', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const taskId = uuidv7();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: headers(),
      payload: { id: taskId, title: '发布版本' },
    });
    expect(created.statusCode).toBe(201);
    const note = created.json().note as { id: string; version: number };
    const updatedNote = await app.inject({
      method: 'PATCH',
      url: `/api/v2/tasks/${taskId}/note`,
      headers: headers(),
      payload: {
        contentMarkdown: '上线前检查数据库迁移',
        baseVersion: note.version,
      },
    });
    expect(updatedNote.statusCode).toBe(200);

    const search = await app.inject({
      method: 'GET',
      url: '/api/v2/tasks?q=数据库迁移',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().items.map((task: { id: string }) => task.id)).toContain(taskId);

    const date = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/date',
      headers: headers(),
      payload: { localDate: '2026-09-21' },
    });
    const placement = await app.inject({
      method: 'POST',
      url: '/api/v2/placements',
      headers: headers(),
      payload: { taskId, timePointId: date.json().id },
    });
    expect(placement.statusCode).toBe(201);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${taskId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().placements[0]).toMatchObject({
      timePoint: { type: 'DATE', localDate: '2026-09-21' },
    });
  });

  it('captures a dated task atomically and replays the complete mutation by idempotency key', async () => {
    const { app, accessToken } = await boot();
    const taskId = uuidv7();
    const pointId = uuidv7();
    const placementId = uuidv7();
    const requestHeaders = {
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    };
    const payload = {
      id: taskId,
      noteId: uuidv7(),
      parentFolderId: null,
      title: '一次完成今日收集',
      localDate: '2026-10-20',
      datePointId: pointId,
      placementId,
    };
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: requestHeaders,
      payload,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      task: { id: taskId },
      note: { id: payload.noteId },
      point: { id: pointId, localDate: '2026-10-20' },
      placement: { id: placementId, taskId, timePointId: pointId },
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: requestHeaders,
      payload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(created.json());
    const today = await app.inject({
      method: 'GET',
      url: '/api/v2/today?localDate=2026-10-20',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(today.json().items).toHaveLength(1);

    const event = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/events',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-id': uuidv7(),
        'idempotency-key': uuidv7(),
      },
      payload: { title: '收集到事件' },
    });
    expect(event.statusCode).toBe(201);
    const eventTask = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-id': uuidv7(),
        'idempotency-key': uuidv7(),
      },
      payload: {
        title: '一次完成事件收集',
        timePointId: event.json().id,
        placementId: uuidv7(),
      },
    });
    expect(eventTask.statusCode).toBe(201);
    expect(eventTask.json().placement).toMatchObject({ timePointId: event.json().id });
    const ambiguous = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-id': uuidv7(),
        'idempotency-key': uuidv7(),
      },
      payload: { title: '目标不能含糊', localDate: '2026-10-20', timePointId: event.json().id },
    });
    expect(ambiguous.statusCode).toBe(400);

    const rejectedId = uuidv7();
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-id': uuidv7(),
        'idempotency-key': uuidv7(),
      },
      payload: {
        id: rejectedId,
        title: '不能留下半条任务',
        localDate: '2026-02-30',
        datePointId: uuidv7(),
        placementId: uuidv7(),
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v2/tasks/${rejectedId}`,
          headers: { authorization: `Bearer ${accessToken}` },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('covers the tree, workflows, steps, placements, event deletion, deletion preview and protocol gate', async () => {
    const { app, store, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const f1 = uuidv7();
    const f2 = uuidv7();
    const t1 = uuidv7();
    const t2 = uuidv7();

    const rootFolder = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: f1, title: '根目录' },
    });
    expect(rootFolder.statusCode).toBe(201);
    const childFolder = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: f2, parentFolderId: f1, title: '子目录' },
    });
    expect(childFolder.statusCode).toBe(201);

    const firstTask = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: headers(),
      payload: { id: t1, parentFolderId: f1, title: '待处理任务' },
    });
    const secondTask = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: headers(),
      payload: { id: t2, parentFolderId: f2, title: '已完成任务' },
    });
    expect(firstTask.statusCode).toBe(201);
    expect(secondTask.statusCode).toBe(201);
    const createdTask = firstTask.json() as { task: { version: number; referenceId: string } };
    const createdSecondTask = secondTask.json() as { task: { version: number } };
    expect(createdTask.task.referenceId).toBe('TASK-1');

    const done = await app.inject({
      method: 'PATCH',
      url: `/api/v2/tasks/${t2}`,
      headers: headers(),
      payload: { status: 'DONE', baseVersion: createdSecondTask.task.version },
    });
    expect(done.statusCode).toBe(200);

    const rootChildren = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(rootChildren.statusCode).toBe(200);
    expect(rootChildren.json().items).toHaveLength(1);
    expect(rootChildren.json().items[0].folder).not.toHaveProperty('status');
    expect(rootChildren.json().items[0].folder).not.toHaveProperty('completedAt');
    expect(rootChildren.json().items[0].aggregate).toEqual({
      todoCount: 1,
      inProgressCount: 0,
      doneCount: 1,
      totalCount: 2,
    });

    const ignoredFolderStatus = await app.inject({
      method: 'PATCH',
      url: `/api/v2/folders/${f1}`,
      headers: headers(),
      payload: { status: 'IN_PROGRESS', baseVersion: 1 },
    });
    expect(ignoredFolderStatus.statusCode).toBe(200);
    expect(ignoredFolderStatus.json()).toMatchObject({
      id: f1,
      title: '根目录',
      version: 1,
    });
    expect(ignoredFolderStatus.json()).not.toHaveProperty('status');
    const unchangedFolder = await app.inject({
      method: 'GET',
      url: `/api/v2/folders/${f1}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(unchangedFolder.json()).toMatchObject({ id: f1, title: '根目录', version: 1 });
    expect(unchangedFolder.json()).not.toHaveProperty('status');

    const renamedFolder = await app.inject({
      method: 'PATCH',
      url: `/api/v2/folders/${f1}`,
      headers: headers(),
      payload: { title: '根目录已改名', status: 'DONE', baseVersion: 1 },
    });
    expect(renamedFolder.statusCode).toBe(200);
    expect(renamedFolder.json()).toMatchObject({
      id: f1,
      title: '根目录已改名',
      version: 2,
    });
    expect(renamedFolder.json()).not.toHaveProperty('status');
    expect(renamedFolder.json()).not.toHaveProperty('completedAt');

    const updatedRootChildren = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(updatedRootChildren.json().items[0].aggregate).toMatchObject({
      todoCount: 1,
      doneCount: 1,
      totalCount: 2,
    });

    const cycle = await app.inject({
      method: 'POST',
      url: '/api/v2/tree/items/move',
      headers: headers(),
      payload: {
        item: { kind: 'FOLDER', id: f1 },
        parentFolderId: f2,
        baseVersion: 2,
      },
    });
    expect(cycle.statusCode).toBe(409);
    expect(cycle.json().code).toBe('TREE_CYCLE');

    // The archive mechanism was removed; deleting an event cascades to its
    // placements while the tasks themselves survive.

    const step = await app.inject({
      method: 'POST',
      url: `/api/v2/tasks/${t1}/steps`,
      headers: headers(),
      payload: { title: '独立步骤', noteMarkdown: 'step note' },
    });
    expect(step.statusCode).toBe(201);
    const stepBody = step.json() as { id: string; version: number };
    const stepDone = await app.inject({
      method: 'PATCH',
      url: `/api/v2/task-steps/${stepBody.id}`,
      headers: headers(),
      payload: { status: 'DONE', baseVersion: stepBody.version },
    });
    expect(stepDone.statusCode).toBe(200);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${t1}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(detail.json().steps[0].status).toBe('DONE');
    expect(detail.json().task.status).toBe('TODO');

    const duplicateTaskId = uuidv7();
    const duplicateNoteId = uuidv7();
    const duplicateStepId = uuidv7();
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/v2/tasks/${t1}/duplicate`,
      headers: headers(),
      payload: { taskId: duplicateTaskId, noteId: duplicateNoteId, stepIds: [duplicateStepId] },
    });
    expect(duplicate.statusCode).toBe(201);
    expect(duplicate.json().task.id).toBe(duplicateTaskId);
    expect(duplicate.json().note.id).toBe(duplicateNoteId);
    expect(duplicate.json().steps[0]).toMatchObject({ id: duplicateStepId, status: 'TODO' });
    const duplicateDetail = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${duplicateTaskId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(duplicateDetail.json()).toMatchObject({ placements: [], workflowMemberships: [] });
    const deletedDuplicate = await app.inject({
      method: 'DELETE',
      url: `/api/v2/tasks/${duplicateTaskId}`,
      headers: headers(),
      payload: { baseVersion: 1 },
    });
    expect(deletedDuplicate.statusCode).toBe(200);
    expect(deletedDuplicate.json().deletedAt).toEqual(expect.any(String));

    const workflow = await app.inject({
      method: 'POST',
      url: '/api/v2/workflows',
      headers: headers(),
      payload: { name: '发布流程' },
    });
    const workflowBody = workflow.json() as { id: string; stages: Array<{ id: string }> };
    const stageId = workflowBody.stages[0]!.id;
    const secondStage = await app.inject({
      method: 'POST',
      url: `/api/v2/workflows/${workflowBody.id}/stages`,
      headers: headers(),
      payload: { name: '验证' },
    });
    expect(secondStage.statusCode).toBe(201);
    const secondStageIdInWorkflow = secondStage.json().id as string;
    const movedStage = await app.inject({
      method: 'POST',
      url: `/api/v2/workflow-stages/${secondStageIdInWorkflow}/move`,
      headers: headers(),
      payload: { beforeId: stageId, baseVersion: 1 },
    });
    expect(movedStage.statusCode).toBe(200);
    const workflowAfterStageMove = await app.inject({
      method: 'GET',
      url: `/api/v2/workflows/${workflowBody.id}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(workflowAfterStageMove.json().stages.map((stage: { id: string }) => stage.id)).toEqual([
      secondStageIdInWorkflow,
      stageId,
    ]);
    const secondWorkflow = await app.inject({
      method: 'POST',
      url: '/api/v2/workflows',
      headers: headers(),
      payload: { name: '另一个流程' },
    });
    const secondStageId = (secondWorkflow.json() as { stages: Array<{ id: string }> }).stages[0]!
      .id;
    const member = await app.inject({
      method: 'POST',
      url: `/api/v2/workflow-stages/${stageId}/tasks`,
      headers: headers(),
      payload: { taskId: t1 },
    });
    expect(member.statusCode).toBe(201);
    const duplicateMember = await app.inject({
      method: 'POST',
      url: `/api/v2/workflow-stages/${stageId}/tasks`,
      headers: headers(),
      payload: { taskId: t1 },
    });
    expect(duplicateMember.statusCode).toBe(409);
    expect(duplicateMember.json().code).toBe('WORKFLOW_TASK_ALREADY_EXISTS');
    const secondMember = await app.inject({
      method: 'POST',
      url: `/api/v2/workflow-stages/${secondStageId}/tasks`,
      headers: headers(),
      payload: { taskId: t1 },
    });
    expect(secondMember.statusCode).toBe(201);

    const date = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/date',
      headers: headers(),
      payload: { localDate: '2026-09-13' },
    });
    const event = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/events',
      headers: headers(),
      payload: { title: '演示事件' },
    });
    const dateId = (date.json() as { id: string }).id;
    const eventId = (event.json() as { id: string }).id;
    for (const timePointId of [dateId, eventId]) {
      const placement = await app.inject({
        method: 'POST',
        url: '/api/v2/placements',
        headers: headers(),
        payload: { taskId: t1, timePointId },
      });
      expect(placement.statusCode).toBe(201);
    }
    const taskPlacements = await app.inject({
      method: 'GET',
      url: `/api/v2/time-points/${eventId}/placements`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(taskPlacements.json().items).toHaveLength(1);

    const eventDetail = await app.inject({
      method: 'GET',
      url: `/api/v2/time-points/${eventId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const eventDelete = await app.inject({
      method: 'DELETE',
      url: `/api/v2/time-points/${eventId}`,
      headers: headers(),
      payload: {
        baseVersion: (eventDetail.json() as { version: number }).version,
      },
    });
    expect(eventDelete.statusCode).toBe(200);
    const eventAfterDelete = await app.inject({
      method: 'GET',
      url: `/api/v2/time-points/${eventId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(eventAfterDelete.statusCode).toBe(404);
    const taskAfterEventDelete = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${t1}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(taskAfterEventDelete.statusCode).toBe(200);

    const preview = await app.inject({
      method: 'POST',
      url: `/api/v2/folders/${f1}/delete-preview`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: {},
    });
    const previewBody = preview.json() as { confirmationToken: string };
    const currentDetail = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${t1}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const currentVersion = (currentDetail.json() as { task: { version: number } }).task.version;
    const changed = await app.inject({
      method: 'PATCH',
      url: `/api/v2/tasks/${t1}`,
      headers: headers(),
      payload: { status: 'IN_PROGRESS', baseVersion: currentVersion },
    });
    expect(changed.statusCode).toBe(200);
    const staleDelete = await app.inject({
      method: 'DELETE',
      url: `/api/v2/folders/${f1}/tree`,
      headers: headers(),
      payload: { confirmationToken: previewBody.confirmationToken },
    });
    expect(staleDelete.statusCode).toBe(409);
    expect(staleDelete.json().code).toBe('SUBTREE_CHANGED');

    const protocolOne = await app.inject({
      method: 'POST',
      url: '/api/v2/sync/push',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { protocolVersion: 1, clientId: uuidv7(), mutations: [] },
    });
    expect(protocolOne.statusCode).toBe(400);
    expect(protocolOne.json().code).toBe('SYNC_PROTOCOL_UNSUPPORTED');
    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v2/sync/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({
      folders: expect.any(Array),
      taskSteps: expect.any(Array),
      workflows: expect.any(Array),
      timePoints: expect.any(Array),
      placements: expect.any(Array),
    });
    expect(store.state.tasks.size).toBe(0);
    await app.close();
  });

  it('preserves client-provided defaultStageId on workflow.create', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const workflowId = uuidv7();
    const defaultStageId = uuidv7();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/workflows',
      headers: headers(),
      payload: {
        id: workflowId,
        name: '离线流程',
        defaultStageId,
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as { stages: Array<{ id: string }> };
    expect(body.stages[0]?.id).toBe(defaultStageId);

    await app.close();
  });

  it('preserves client-provided task and note ids from an offline mutation', async () => {
    const { app, accessToken } = await boot();
    const taskId = uuidv7();
    const noteId = uuidv7();
    const mutationId = uuidv7();
    const pushed = await app.inject({
      method: 'POST',
      url: '/api/v2/sync/push',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-id': uuidv7(),
      },
      payload: {
        protocolVersion: 2,
        clientId: uuidv7(),
        mutations: [
          {
            mutationId,
            command: 'task.create',
            entityId: taskId,
            baseVersion: null,
            occurredAt: new Date().toISOString(),
            payload: { parentFolderId: null, title: '离线任务', noteId },
          },
        ],
      },
    });

    expect(pushed.statusCode).toBe(200);
    expect(pushed.json().results).toMatchObject([{ mutationId, status: 'applied' }]);
    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v2/sync/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(snapshot.json().tasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: taskId })]),
    );
    expect(snapshot.json().notes).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: noteId, taskId })]),
    );
    await app.close();
  });

  it('rolls an active date forward through v2 and undoes it', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const openTaskId = uuidv7();
    const doneTaskId = uuidv7();

    const date = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/date',
      headers: headers(),
      payload: { localDate: '2026-09-20' },
    });
    const dateId = date.json().id as string;
    for (const taskId of [openTaskId, doneTaskId])
      await app.inject({
        method: 'POST',
        url: '/api/v2/tasks',
        headers: headers(),
        payload: { id: taskId, parentFolderId: null, title: `任务 ${taskId.slice(0, 4)}` },
      });
    await app.inject({
      method: 'POST',
      url: '/api/v2/placements',
      headers: headers(),
      payload: { taskId: openTaskId, timePointId: dateId },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v2/placements',
      headers: headers(),
      payload: { taskId: doneTaskId, timePointId: dateId },
    });
    const doneTask = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${doneTaskId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v2/tasks/${doneTaskId}`,
      headers: headers(),
      payload: { status: 'DONE', baseVersion: doneTask.json().task.version },
    });

    const rolled = await app.inject({
      method: 'POST',
      url: '/api/v2/dates/2026-09-20/rollover',
      headers: headers(),
      payload: {},
    });
    expect(rolled.statusCode).toBe(200);
    const outcome = rolled.json() as {
      createdIds: string[];
      skippedTaskIds: string[];
      targetDate: string;
    };
    // Only the still-open task moves; the DONE task is skipped, never duplicated.
    expect(outcome.targetDate).toBe('2026-09-21');
    expect(outcome.createdIds).toHaveLength(1);
    expect(outcome.skippedTaskIds).toEqual([doneTaskId]);

    const undone = await app.inject({
      method: 'POST',
      url: '/api/v2/rollovers/undo',
      headers: headers(),
      payload: { placementIds: outcome.createdIds },
    });
    expect(undone.statusCode).toBe(200);
    expect(undone.json().removedIds).toEqual(outcome.createdIds);

    await app.close();
  });

  it('clears an event reached state through timePoint.unreach', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const event = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/events',
      headers: headers(),
      payload: { title: '发布窗口' },
    });
    const eventId = event.json().id as string;
    const eventVersion = event.json().version as number;

    const reached = await app.inject({
      method: 'POST',
      url: `/api/v2/time-points/${eventId}/reach`,
      headers: headers(),
      payload: { baseVersion: eventVersion },
    });
    expect(reached.statusCode).toBe(200);
    const reachedBody = reached.json() as { reachedAt: string | null; version: number };
    expect(reachedBody.reachedAt).not.toBeNull();

    const cleared = await app.inject({
      method: 'POST',
      url: `/api/v2/time-points/${eventId}/unreach`,
      headers: headers(),
      payload: { baseVersion: reachedBody.version },
    });
    expect(cleared.statusCode).toBe(200);
    const clearedBody = cleared.json() as { reachedAt: string | null; version: number };
    expect(clearedBody.reachedAt).toBeNull();
    expect(clearedBody.version).toBe(reachedBody.version + 1);

    // Reusing the stale version after the clear must conflict, not silently pass.
    const stale = await app.inject({
      method: 'POST',
      url: `/api/v2/time-points/${eventId}/unreach`,
      headers: headers(),
      payload: { baseVersion: reachedBody.version },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('VERSION_CONFLICT');

    // Dates have no reach state to clear.
    const date = await app.inject({
      method: 'POST',
      url: '/api/v2/time-points/date',
      headers: headers(),
      payload: { localDate: '2026-10-17' },
    });
    const dateUnreach = await app.inject({
      method: 'POST',
      url: `/api/v2/time-points/${date.json().id}/unreach`,
      headers: headers(),
      payload: { baseVersion: date.json().version },
    });
    expect(dateUnreach.statusCode).toBe(400);
    expect(dateUnreach.json().code).toBe('VALIDATION_FAILED');

    await app.close();
  });

  it('keeps stateless folder reads/writes compatible with legacy clients without folder lifecycle', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const folderId = uuidv7();
    const secondFolderId = uuidv7();
    const childFolderId = uuidv7();
    const taskId = uuidv7();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: folderId, title: '兼容目录', status: 'DONE' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).not.toHaveProperty('status');
    expect(created.json()).not.toHaveProperty('completedAt');

    const second = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: secondFolderId, title: '第二个目录', status: 'IN_PROGRESS' },
    });
    expect(second.statusCode).toBe(201);
    const child = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: childFolderId, parentFolderId: folderId, title: '子目录' },
    });
    expect(child.statusCode).toBe(201);

    const task = await app.inject({
      method: 'POST',
      url: '/api/v2/tasks',
      headers: headers(),
      payload: { id: taskId, parentFolderId: folderId, title: '普通任务' },
    });
    expect(task.statusCode).toBe(201);
    expect(task.json().task.status).toBe('TODO');

    const folders = await app.inject({
      method: 'GET',
      url: '/api/v2/folders',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(folders.json().items).toHaveLength(3);
    for (const folder of folders.json().items) {
      expect(folder).not.toHaveProperty('status');
      expect(folder).not.toHaveProperty('completedAt');
    }

    const renameWithStatus = await app.inject({
      method: 'PATCH',
      url: `/api/v2/folders/${secondFolderId}`,
      headers: headers(),
      payload: { title: '改名目录', status: 'DONE', baseVersion: 1 },
    });
    expect(renameWithStatus.statusCode).toBe(200);
    expect(renameWithStatus.json()).toMatchObject({
      id: secondFolderId,
      title: '改名目录',
      version: 2,
    });
    expect(renameWithStatus.json()).not.toHaveProperty('status');

    const statusOnly = await app.inject({
      method: 'PATCH',
      url: `/api/v2/folders/${secondFolderId}`,
      headers: headers(),
      payload: { status: 'TODO', baseVersion: 2 },
    });
    expect(statusOnly.statusCode).toBe(200);
    expect(statusOnly.json()).toMatchObject({
      id: secondFolderId,
      title: '改名目录',
      version: 2,
    });
    expect(statusOnly.json()).not.toHaveProperty('status');
    expect(statusOnly.json()).not.toHaveProperty('completedAt');
    const afterNoop = await app.inject({
      method: 'GET',
      url: `/api/v2/folders/${secondFolderId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(afterNoop.json()).toMatchObject({ title: '改名目录', version: 2 });

    // Legacy folder moves carry an ignored expectedStatus; new folder moves
    // omit it. Task moves still require the task status guard.
    const movedWithLegacyStatus = await app.inject({
      method: 'POST',
      url: '/api/v2/tree/items/move',
      headers: headers(),
      payload: {
        item: { kind: 'FOLDER', id: secondFolderId },
        parentFolderId: null,
        before: { kind: 'FOLDER', id: folderId },
        expectedStatus: 'DONE',
        baseVersion: 2,
      },
    });
    expect(movedWithLegacyStatus.statusCode).toBe(200);
    expect(movedWithLegacyStatus.json().folder).not.toHaveProperty('status');
    const rootAfterMove = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(
      rootAfterMove
        .json()
        .items.filter((item: { kind: string }) => item.kind === 'FOLDER')
        .map((item: { folder: { id: string } }) => item.folder.id),
    ).toEqual([secondFolderId, folderId]);
    const folderAfterMove = await app.inject({
      method: 'GET',
      url: `/api/v2/folders/${folderId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const movedWithoutStatus = await app.inject({
      method: 'POST',
      url: '/api/v2/tree/items/move',
      headers: headers(),
      payload: {
        item: { kind: 'FOLDER', id: folderId },
        parentFolderId: null,
        before: { kind: 'FOLDER', id: secondFolderId },
        baseVersion: folderAfterMove.json().version,
      },
    });
    expect(movedWithoutStatus.statusCode).toBe(200);
    expect(movedWithoutStatus.json().folder).not.toHaveProperty('status');

    const taskWithoutStatus = await app.inject({
      method: 'POST',
      url: '/api/v2/tree/items/move',
      headers: headers(),
      payload: {
        item: { kind: 'TASK', id: taskId },
        parentFolderId: childFolderId,
        baseVersion: 1,
      },
    });
    expect(taskWithoutStatus.statusCode).toBe(400);
    const taskWrongStatus = await app.inject({
      method: 'POST',
      url: '/api/v2/tree/items/move',
      headers: headers(),
      payload: {
        item: { kind: 'TASK', id: taskId },
        parentFolderId: childFolderId,
        expectedStatus: 'DONE',
        baseVersion: 1,
      },
    });
    expect(taskWrongStatus.statusCode).toBe(409);
    expect(taskWrongStatus.json().code).toBe('VERSION_CONFLICT');

    // Legacy Android reads receive a derived, read-only compatibility status;
    // requests announcing the stateless folder model receive none.
    const legacyTree = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: { authorization: `Bearer ${accessToken}`, 'x-client-platform': 'android' },
    });
    expect(legacyTree.statusCode).toBe(200);
    const legacyFolder = legacyTree
      .json()
      .items.find((item: { kind: string }) => item.kind === 'FOLDER');
    expect(legacyFolder.folder).toMatchObject({ id: folderId, status: 'TODO', completedAt: null });
    expect(legacyFolder.aggregate).toMatchObject({
      status: 'TODO',
      todoCount: 1,
      totalCount: 1,
    });
    const newAndroidTree = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-client-platform': 'android',
        'x-taskdock-folder-model': 'stateless-v1',
      },
    });
    const newFolder = newAndroidTree
      .json()
      .items.find((item: { kind: string }) => item.kind === 'FOLDER');
    expect(newFolder.folder).not.toHaveProperty('status');
    expect(newFolder.folder).not.toHaveProperty('completedAt');
    expect(newFolder.aggregate).not.toHaveProperty('status');

    const legacyWebTree = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: { authorization: `Bearer ${accessToken}`, 'sec-fetch-mode': 'cors' },
    });
    const legacyWebFolder = legacyWebTree
      .json()
      .items.find((item: { kind: string }) => item.kind === 'FOLDER');
    expect(legacyWebFolder.folder).toMatchObject({ id: folderId, status: 'TODO' });
    expect(legacyWebFolder.aggregate).toMatchObject({ status: 'TODO' });
    const newWebTree = await app.inject({
      method: 'GET',
      url: '/api/v2/tree/children?parentFolderId=root',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'sec-fetch-mode': 'cors',
        'x-taskdock-folder-model': 'stateless-v1',
      },
    });
    const newWebFolder = newWebTree
      .json()
      .items.find((item: { kind: string }) => item.kind === 'FOLDER');
    expect(newWebFolder.folder).not.toHaveProperty('status');
    expect(newWebFolder.aggregate).not.toHaveProperty('status');

    // Sync push accepts legacy create/move shapes and acknowledges status-only
    // updates without changing data; snapshots stay free of lifecycle fields.
    const legacyPush = await app.inject({
      method: 'POST',
      url: '/api/v2/sync/push',
      headers: { authorization: `Bearer ${accessToken}`, 'x-client-id': uuidv7() },
      payload: {
        protocolVersion: 2,
        clientId: uuidv7(),
        mutations: [
          {
            mutationId: uuidv7(),
            command: 'folder.update',
            entityId: secondFolderId,
            baseVersion: 2,
            occurredAt: new Date().toISOString(),
            payload: { status: 'DONE' },
          },
          {
            mutationId: uuidv7(),
            command: 'folder.create',
            entityId: uuidv7(),
            baseVersion: null,
            occurredAt: new Date().toISOString(),
            payload: { parentFolderId: null, title: '同步旧目录', status: 'IN_PROGRESS' },
          },
          {
            mutationId: uuidv7(),
            command: 'tree.move',
            entityId: folderId,
            baseVersion: 3,
            occurredAt: new Date().toISOString(),
            payload: {
              item: { kind: 'FOLDER', id: folderId },
              parentFolderId: null,
              before: { kind: 'FOLDER', id: secondFolderId },
              expectedStatus: 'DONE',
            },
          },
        ],
      },
    });
    expect(legacyPush.statusCode).toBe(200);
    expect(legacyPush.json().results.map((result: { status: string }) => result.status)).toEqual([
      'applied',
      'applied',
      'applied',
    ]);
    expect(legacyPush.json().results[0].result).toMatchObject({ id: secondFolderId });
    expect(legacyPush.json().results[0].result).not.toHaveProperty('status');
    expect(legacyPush.json().results[2].result.folder).not.toHaveProperty('status');

    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v2/sync/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(snapshot.statusCode).toBe(200);
    for (const folder of snapshot.json().folders) {
      expect(folder).not.toHaveProperty('status');
      expect(folder).not.toHaveProperty('completedAt');
    }
    expect(snapshot.json().tasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: taskId, status: 'TODO' })]),
    );
    await app.close();
  });

  it('acknowledges a legacy status-only folder.update queue without mutation or blocking the batch', async () => {
    const { app, accessToken } = await boot();
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-client-id': uuidv7(),
      'idempotency-key': uuidv7(),
    });
    const folderId = uuidv7();
    const taskId = uuidv7();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/folders',
      headers: headers(),
      payload: { id: folderId, title: '旧队列目录' },
    });
    expect(created.statusCode).toBe(201);
    const before = await app.inject({
      method: 'GET',
      url: '/api/v2/sync/status',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const clientId = uuidv7();
    const statusMutation = {
      mutationId: uuidv7(),
      command: 'folder.update',
      entityId: folderId,
      baseVersion: 1,
      occurredAt: new Date().toISOString(),
      payload: { status: 'DONE' },
    };
    const createMutation = {
      mutationId: uuidv7(),
      command: 'task.create',
      entityId: taskId,
      baseVersion: null,
      occurredAt: new Date().toISOString(),
      payload: { parentFolderId: folderId, title: '同批合法任务' },
    };
    const push = () =>
      app.inject({
        method: 'POST',
        url: '/api/v2/sync/push',
        headers: { authorization: `Bearer ${accessToken}`, 'x-client-id': clientId },
        payload: {
          protocolVersion: 2,
          clientId,
          mutations: [statusMutation, createMutation],
        },
      });
    const first = await push();
    expect(first.statusCode).toBe(200);
    expect(first.json().results).toMatchObject([
      {
        mutationId: statusMutation.mutationId,
        status: 'applied',
        replayed: false,
        result: { id: folderId, title: '旧队列目录', version: 1 },
      },
      {
        mutationId: createMutation.mutationId,
        status: 'applied',
        replayed: false,
        result: { task: { id: taskId, status: 'TODO', parentFolderId: folderId } },
      },
    ]);
    expect(first.json().results[0].result).not.toHaveProperty('status');
    expect(first.json().results[0].result).not.toHaveProperty('completedAt');

    const folderAfter = await app.inject({
      method: 'GET',
      url: `/api/v2/folders/${folderId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(folderAfter.json()).toMatchObject({
      id: folderId,
      title: '旧队列目录',
      version: 1,
    });

    const pull = await app.inject({
      method: 'GET',
      url: `/api/v2/sync/pull?cursor=${before.json().cursor}&limit=100`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(pull.statusCode).toBe(200);
    const changes = pull.json().changes as Array<{
      entityType: string;
      entityId: string;
      snapshot?: Record<string, unknown>;
    }>;
    expect(
      changes.some((change) => change.entityType === 'task' && change.entityId === taskId),
    ).toBe(true);
    expect(
      changes.some((change) => change.entityType === 'folder' && change.entityId === folderId),
    ).toBe(false);
    for (const change of changes) {
      if (change.entityType !== 'folder') continue;
      expect(change.snapshot).not.toHaveProperty('status');
      expect(change.snapshot).not.toHaveProperty('completedAt');
    }

    const replay = await push();
    expect(replay.statusCode).toBe(200);
    expect(replay.json().results).toMatchObject([
      {
        mutationId: statusMutation.mutationId,
        status: 'applied',
        replayed: true,
        result: { id: folderId, title: '旧队列目录', version: 1 },
      },
      {
        mutationId: createMutation.mutationId,
        status: 'applied',
        replayed: true,
      },
    ]);
    expect(replay.json().results[0].result).not.toHaveProperty('status');
    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v2/sync/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(snapshot.json().folders).toEqual([
      expect.objectContaining({ id: folderId, title: '旧队列目录', version: 1 }),
    ]);
    expect(snapshot.json().folders[0]).not.toHaveProperty('status');
    expect(snapshot.json().tasks).toHaveLength(1);
    await app.close();
  });
});
