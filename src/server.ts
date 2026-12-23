import { app } from './app.js';

const configuredPort = process.env.PORT ?? '3000';
const port = Number(configuredPort);

if (!/^\d+$/.test(configuredPort) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

app.listen(port, () => {
  console.log(`Tomato Live listening on port ${port}`);
});
