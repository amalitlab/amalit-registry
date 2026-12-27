// Preloaded into a child process by src/config.test.ts: writes `canary.listen` / `canary.connect` to stderr whenever the
// process opens a listening port or an outgoing TCP connection, so a test can see that a refused boot opened neither.
import net from 'node:net';

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  process.stderr.write('canary.listen\n');
  return listen.apply(this, args);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  process.stderr.write('canary.connect\n');
  return connect.apply(this, args);
};
