import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError } from '@kg/shared';
import type { Logger } from '@kg/observability';
import type { Context } from './context.ts';
import { authenticate, authRoutes } from './routes/auth.ts';
import { knowledgeBaseRoutes } from './routes/knowledge-bases.ts';
import { documentRoutes } from './routes/documents.ts';
import { graphRoutes } from './routes/graph.ts';
import { queryRoutes } from './routes/query.ts';
import { monitoringRoutes } from './routes/monitoring.ts';
import { organizationRoutes } from './routes/organization.ts';
import { eventRoutes } from './routes/events.ts';

export async function buildServer(ctx: Context, log: Logger) {
  const app = Fastify({ loggerInstance: log, trustProxy: ctx.config.TRUST_PROXY, bodyLimit: 1024 * 1024, genReqId: () => crypto.randomUUID(), disableRequestLogging: ctx.config.NODE_ENV === 'test' }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('principal', null);

  app.setErrorHandler((e: FastifyError | AppError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) => reply.status(status).send({ error: { code, message, details, request_id: req.id } });
    if (e instanceof AppError) return send(e.status, e.code, e.message, e.details);
    if (hasZodFastifySchemaValidationErrors(e)) return send(400, 'validation_error', 'The request is not valid', e.validation.map((v) => ({ path: `${e.validationContext}${v.instancePath.replaceAll('/', '.')}`, message: v.message })));
    const status = (e as FastifyError).statusCode ?? 500;
    if (status < 500) return send(status, status === 429 ? 'rate_limited' : 'request_error', e.message);
    req.log.error({ err: e }, 'request failed');
    return send(500, 'internal_error', 'Something went wrong. Quote the request ID when reporting this.');
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'not_found', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } }));
  app.addHook('onSend', async (req, reply) => { reply.header('x-request-id', req.id); });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: ctx.config.MAX_UPLOAD_MB * 1048576, files: ctx.config.MAX_FILES_PER_UPLOAD, fields: 10, fieldSize: 10_000 } });
  await app.register(websocket, { options: { maxPayload: 4096 } });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0', info: { title: 'Knowledge Graph Platform API', version: '1.0.0', description: 'Documents in, evidence-backed graph and multi-hop answers out. Authenticate with `Authorization: Bearer <api key>`.' },
      servers: [{ url: '/' }], components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } } }, security: [{ apiKey: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs', staticCSP: true });

  app.addHook('onRequest', async (req) => { await authenticate(ctx, req); });
  await app.register(rateLimit, {
    global: true, max: ctx.config.RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute', redis: ctx.redis, nameSpace: 'rl:', skipOnError: true, hook: 'preHandler',
    keyGenerator: (req) => req.principal?.apiKeyId ?? req.principal?.userId ?? req.ip,
    errorResponseBuilder: (_req, c) => new AppError(429, 'rate_limited', `Too many requests. Try again in ${c.after}.`),
  });

  app.get('/healthz', { schema: { hide: true }, config: { rateLimit: false } }, async () => ({ status: 'ok' }));
  await app.register(async (v1) => {
    await v1.register(authRoutes(ctx));
    await v1.register(organizationRoutes(ctx));
    await v1.register(knowledgeBaseRoutes(ctx));
    await v1.register(documentRoutes(ctx));
    await v1.register(graphRoutes(ctx));
    await v1.register(queryRoutes(ctx));
    await v1.register(monitoringRoutes(ctx));
    await v1.register(eventRoutes(ctx));
  }, { prefix: '/api/v1' });
  return app;
}
