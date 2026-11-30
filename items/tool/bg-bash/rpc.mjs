import {once} from 'node:events';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {state} from './state.mjs';

const WebSocket = createRequire(join(state, 'runtime', 'package.json'))('ws');

export class ThreadNotLoaded extends Error {}

export async function requireLoadedThread(rpc, threadId) {
  let cursor;
  do {
    const page = await rpc.call('thread/loaded/list', {cursor, limit: 100});
    if (page.data.includes(threadId)) return;
    cursor = page.nextCursor;
  } while (cursor);
  throw new ThreadNotLoaded('The configured App Server does not have the calling thread loaded');
}

export function connect(socket, onEvent = () => {}) {
  const client = new WebSocket(`ws+unix:${socket}:/`, {
    handshakeTimeout: 8_000,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
  });
  const ready = once(client, 'open');
  const requests = new Map();
  let serial = 0;
  let failure;
  function failed(error) {
    failure ??= error;
    for (const request of requests.values()) request.reject(failure);
    requests.clear();
  }
  client.on('error', failed);
  client.on('close', (status) => failed(new Error(`App Server connection closed (${status})`)));
  client.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      failed(new Error('App Server emitted invalid JSON'));
      return;
    }
    const request = requests.get(message.id);
    if (message.method && message.id !== undefined) {
      send({
        id: message.id,
        error: {code: -32601, message: 'This probe does not handle interactive requests'},
      });
      onEvent(message);
    } else if (request) {
      requests.delete(message.id);
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
    } else if (message.method) {
      onEvent(message);
    }
  });
  function send(message) {
    client.send(JSON.stringify({jsonrpc: '2.0', ...message}), (error) => {
      if (error) failed(error);
    });
  }
  return {
    call(method, params) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          requests.delete(id);
          reject(new Error(`${method}: App Server response timed out`));
        }, 8_000);
        requests.set(id, {
          method,
          resolve: (result) => { clearTimeout(timer); resolve(result); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        send({id, method, params});
      });
    },
    async initialize(name) {
      await ready;
      await this.call('initialize', {
        clientInfo: {name, version: '0.0.1'},
        capabilities: {experimentalApi: true},
      });
      send({method: 'initialized'});
    },
    close() {
      client.close();
    },
  };
}
