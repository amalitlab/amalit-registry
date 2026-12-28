// A small push target for the two-host test: answers 204 to every POST and prints one line per push (no body) so the run can count them.
import { createServer } from 'node:http';

createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    console.log(`push ${req.method}`);
    res.writeHead(204).end();
  });
}).listen(9000, '0.0.0.0', () => console.log('push-target listening'));
