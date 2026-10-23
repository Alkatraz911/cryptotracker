import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'http';
import express, { Express } from 'express';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
// Imports the COMPILED output, not ../src/*.ts. Vercel's own bundler (esbuild)
// does not implement emitDecoratorMetadata, which Nest's constructor-based DI
// relies on throughout this app. `nest build` (real tsc, run in the Vercel
// Build Command — see vercel.json) already produced plain JS with the
// decorator metadata baked in; importing THAT sidesteps the gap.
import { AppModule } from '../dist/app.module';
import { configureApp, assertSecureConfig } from '../dist/bootstrap';

let appPromise: Promise<Express> | null = null;

async function bootstrapServerless(): Promise<Express> {
  const expressInstance = express();
  const app = await NestFactory.create(AppModule, new ExpressAdapter(expressInstance), {
    logger: ['error', 'warn'],
    // Nest's default on a failed boot is process.exit(1), which kills the
    // function before handler() can answer. Throw instead — see bootFailed().
    abortOnError: false,
  });
  configureApp(app);
  assertSecureConfig(app);
  await app.init(); // NOT app.listen() — Vercel owns the HTTP server
  return expressInstance;
}

// A failed boot is remembered briefly, so a browser's burst of requests
// (preflight + call, several panels) gets answered at once instead of each
// re-trying the database; after that the next request boots afresh.
const BOOT_RETRY_MS = 15_000;
let lastBootFailure: { at: number; err: unknown } | null = null;

function getApp(): Promise<Express> {
  if (!appPromise) {
    if (lastBootFailure && Date.now() - lastBootFailure.at < BOOT_RETRY_MS) return Promise.reject(lastBootFailure.err);
    appPromise = bootstrapServerless().then((app) => {
      lastBootFailure = null;
      return app;
    }, (err) => {
      appPromise = null; // don't cache a failed boot for good
      lastBootFailure = { at: Date.now(), err };
      throw err;
    });
  }
  return appPromise;
}

// Vercel's Node.js runtime invokes this directly as a plain Node (req, res)
// handler — it is NOT the AWS Lambda event/context model, so no
// @vendia/serverless-express (or similar) translation layer is needed. An
// Express app instance IS a (req, res) function, so we just forward to it.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  let expressInstance: Express;
  try {
    expressInstance = await getApp();
  } catch (err) {
    bootFailed(req, res, err);
    return;
  }
  expressInstance(req, res);
}

// The app could not boot (typically: the database is unreachable). Answer
// ourselves instead of letting the function crash — Vercel's own 500 page has
// no CORS headers, so the browser would report a misleading CORS error.
function bootFailed(req: IncomingMessage, res: ServerResponse, err: unknown) {
  // pg reports "connection refused" as an AggregateError with an empty message.
  const e = err as Error & { code?: string; errors?: Array<{ message?: string }> };
  const reason = e?.message || e?.code || e?.errors?.map((x) => x?.message).filter(Boolean).join('; ') || String(err);
  console.error(`[Boot] app failed to start: ${reason}`);
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
    res.setHeader('Access-Control-Allow-Headers', String(req.headers['access-control-request-headers'] ?? 'Content-Type, Authorization'));
    res.statusCode = 204;
    res.end();
    return;
  }
  res.statusCode = 503;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const dbDown = /database|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|tenant|password authentication|getaddrinfo/i.test(reason);
  res.end(JSON.stringify({
    statusCode: 503,
    error: dbDown ? 'Сервер не смог запуститься: база данных недоступна' : 'Сервер не смог запуститься',
  }));
}
