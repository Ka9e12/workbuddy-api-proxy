import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {readBody, request} from '../src/utils/http-client.js';

test('explicit invalid proxy config fails instead of falling back to direct request', async () => {
	await assert.rejects(
		request('https://example.com', {proxyUrl: 'http://[invalid-proxy', timeout: 100}),
		/Invalid proxy config/
	);
});

test('readBody times out stalled response bodies', async () => {
	const stream = new PassThrough();
	stream.write('partial');

	await assert.rejects(
		readBody(stream, 10),
		/Response body timeout/
	);
});
