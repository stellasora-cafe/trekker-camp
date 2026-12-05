/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { request as httpRequest } from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';

let ownsKeys = false;

export function enterModerationProcess() {
	ownsKeys = true;
}

export function canReadCaseKeys() {
	return ownsKeys || process.env.NODE_ENV === 'test';
}

export function isCaseEndpoint(name: string, body?: Record<string, unknown>) {
	return name.startsWith('heartlink/abuse-appeals/') || name.startsWith('admin/heartlink/abuse-') ||
		name === 'users/report-abuse' && (body?.encryptionVersion === 1 || Boolean(body?.operation));
}

export async function relayCaseRequest(socketPath: string | undefined, request: FastifyRequest, reply: FastifyReply) {
	reply.header('Cache-Control', 'no-store');
	try {
		if (!socketPath) throw new Error('Moderation service unavailable');
		const headers: OutgoingHttpHeaders = { 'content-type': 'application/json', 'x-forwarded-for': request.ip };
		for (const name of ['authorization', 'x-camp-client', 'x-camp-desktop-version', 'x-camp-host-api']) headers[name] = request.headers[name] ?? '';
		const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
			const call = httpRequest({ socketPath, method: 'POST', path: request.url.split('?')[0], headers }, resolve);
			call.setTimeout(60000, () => call.destroy(new Error('Moderation request timed out')));
			call.once('error', reject);
			call.end(JSON.stringify(request.body));
		});
		reply.code(upstream.statusCode ?? 503);
		if (upstream.headers['content-type']) reply.type(upstream.headers['content-type']);
		return reply.send(upstream);
	} catch {
		return reply.code(503).send({ error: { code: 'MATERIAL_UNAVAILABLE', message: 'Moderation service unavailable.' } });
	}
}
