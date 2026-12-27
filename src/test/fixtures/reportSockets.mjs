// Preloaded into a child process by src/config.test.ts: writes `canary.listen` / `canary.connect` to stderr whenever the
// process opens a TCP port or an outgoing TCP connection, so a test can see that a refused boot opened neither.
// A local socket path (tsx's own IPC channel) is not a port and is not reported.
import net from 'node:net';

function isPath(args) {
  const [first] = args;
  if (typeof first === 'string') return !/^[0-9]+$/.test(first);
  return first !== null && typeof first === 'object' && typeof first.path === 'string';
}
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (!isPath(args)) process.stderr.write('canary.listen\n');
  return listen.apply(this, args);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!isPath([options])) process.stderr.write('canary.connect\n');
  return connect.apply(this, args);
};
