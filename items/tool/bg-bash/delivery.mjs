import {isAbsolute} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connect, requireLoadedThread, ThreadNotLoaded} from './rpc.mjs';

async function requirePersistentThread(rpc, threadId) {
  const {thread} = await rpc.call('thread/read', {threadId, includeTurns: false});
  if (thread.id !== threadId || thread.ephemeral !== false ||
      typeof thread.path !== 'string' || !isAbsolute(thread.path)) {
    throw new Error('Desktop queue requires the calling thread to be persisted on this host');
  }
}

export async function selectDelivery(rpc, threadId, desktopQueue) {
  try {
    await requireLoadedThread(rpc, threadId);
    return 'app-server';
  } catch (error) {
    if (!desktopQueue || !(error instanceof ThreadNotLoaded)) throw error;
    await requirePersistentThread(rpc, threadId);
    return 'desktop-queue';
  }
}

export async function deliverResult({socket, threadId, deliveryMode = 'app-server'}, result, record) {
  const delays = [0, 1_000, 3_000, 8_000];
  for (const [index, delay] of delays.entries()) {
    if (delay) await sleep(delay);
    const attempt = index + 1;
    let rpc;
    let attempted = false;
    try {
      rpc = connect(socket);
      await rpc.initialize('waystone-bg-bash');
      let receipt;
      if (deliveryMode === 'desktop-queue') {
        await requirePersistentThread(rpc, threadId);
        const status = result.exit_code === 0 ? 'succeeded' : 'failed';
        attempted = true;
        const {queuedSubmission} = await rpc.call('thread/queue/add', {
          threadId,
          clientUserMessageId: result.job_id,
          input: [{type: 'text', text: `[bg_bash 后台事件] job_id=${result.job_id} status=${status}`}],
        });
        receipt = {status: 'queued', queue_id: queuedSubmission.id};
      } else {
        await requireLoadedThread(rpc, threadId);
        attempted = true;
        const reply = await rpc.call('turn/start', {
          threadId,
          input: [],
          turnTrigger: 'job_completed',
          toolOutput: {namespace: 'bg_bash', name: 'completed', output: JSON.stringify(result), retain: true},
        });
        receipt = {status: 'accepted', turn_id: reply.turn.id};
      }
      record({...receipt, attempt});
      return;
    } catch (error) {
      const status = attempted ? 'unknown' : attempt === delays.length ? 'unavailable' : 'pending';
      record({status, attempt, error: error.message});
      // A lost response after a write cannot distinguish acceptance from unavailability.
      if (attempted) return;
    } finally {
      rpc?.close();
    }
  }
}
