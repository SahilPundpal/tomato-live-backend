# Tomato Live – Order Dispatch and Live Tracking Backend

Tomato Live is a backend project for food delivery dispatch and live order tracking.

The initial Express application provides a health check and consistent JSON error responses. Dispatch, tracking, authentication, and data storage are planned. No database, Redis instance, Docker container, or credentials are needed at this stage.

## Getting started

Use Node.js 22.18.0 and npm 10.9.3 to match the development environment. From the repository root, run

```sh
npm ci
npm run dev
```

Open [http://localhost:3000/health](http://localhost:3000/health). The development server watches source files and loads an optional `.env` file. To customize it, copy `.env.example` to `.env` and edit the values. In PowerShell, use `Copy-Item .env.example .env`.

`PORT` defaults to `3000` and accepts integers from 1 through 65535. An invalid value stops startup. Express uses `NODE_ENV` to select its environment.

## Development and testing

| Command                | Purpose                                             |
| ---------------------- | --------------------------------------------------- |
| `npm run dev`          | Start the TypeScript server and reload on changes   |
| `npm run typecheck`    | Check source and tests without emitting files       |
| `npm run lint`         | Check code with ESLint                              |
| `npm run lint:fix`     | Apply available ESLint fixes                        |
| `npm run format`       | Format files with Prettier                          |
| `npm run format:check` | Check formatting without writing files              |
| `npm test`             | Run all Vitest integration tests once               |
| `npm run test:watch`   | Rerun affected tests on changes                     |
| `npm run build`        | Compile application code and source maps to `dist/` |
| `npm start`            | Run the compiled server with Node.js                |

Supertest exercises the Express app directly. You can run the tests with the development server stopped.

For production, run `npm run build` followed by `npm start`. Set `NODE_ENV=production` and any custom `PORT` in the process environment. The start script does not load the development `.env` file.

## Health check

`GET /health` returns HTTP 200 with content type `application/json` when the app is responding.

```json
{
  "status": "ok",
  "service": "tomato-live-backend"
}
```

Unknown routes return HTTP 404 with code `NOT_FOUND`. Malformed JSON returns HTTP 400 with code `INVALID_JSON`. Both responses use the same error structure.

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Route not found"
  }
}
```

## Project structure

```text
src/
  app.ts                     Express setup and route registration
  server.ts                  Port validation and HTTP listener
  middleware/
    errorHandler.ts          JSON error responses
    notFound.ts              Unmatched routes
tests/
  integration/
    health.test.ts           Health and error response tests
tsconfig.json                Strict checks for source and tests
tsconfig.build.json          Application-only build
```

## AI usage log

- ChatGPT assisted with project planning.
- Codex assisted with initial project scaffolding, configuration, Express middleware, integration tests, documentation, and verification.
