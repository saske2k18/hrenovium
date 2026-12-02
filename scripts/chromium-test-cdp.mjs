import {setTimeout as delay} from 'node:timers/promises';

export async function waitFor(operation, label) {
  const end = Date.now() + 15000;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await operation();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error('Timed out: ' + label, {cause: lastError});
}

export async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 0;
  const opened = Promise.withResolvers();
  socket.addEventListener('open', opened.resolve, {once: true});
  socket.addEventListener('error', opened.reject, {once: true});
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) {
      listeners.get(message.method)?.(message.params);
      return;
    }
    const task = pending.get(message.id);
    if (task) {
      pending.delete(message.id);
      message.error ? task.reject(new Error(message.error.message)) :
                      task.resolve(message.result);
    }
  });
  socket.addEventListener('close', () => {
    for (const task of pending.values()) {
      task.reject(new Error('CDP socket closed'));
    }
  });
  await opened.promise;
  return {
    send(method, params = {}) {
      const id = ++nextId;
      const task = Promise.withResolvers();
      pending.set(id, task);
      socket.send(JSON.stringify({id, method, params}));
      return task.promise;
    },
    on(method, listener) { listeners.set(method, listener); },
    close() { socket.close(); },
  };
}

export async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ||
                    result.exceptionDetails.text);
  }
  return result.result.value;
}
