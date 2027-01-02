/*
	***** BEGIN LICENSE BLOCK *****
	
	Copyright © 2026 Corporation for Digital Scholarship
					Vienna, Virginia, USA
					http://zotero.org
	
	This file is part of Zotero.
	
	Zotero is free software: you can redistribute it and/or modify
	it under the terms of the GNU Affero General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
	
	Zotero is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY; without even the implied warranty of
	MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
	GNU Affero General Public License for more details.

	You should have received a copy of the GNU Affero General Public License
	along with Zotero.  If not, see <http://www.gnu.org/licenses/>.
	
	***** END LICENSE BLOCK *****
*/

import http from 'http';
import { background, delay, Tab } from '../support/utils.mjs';

describe('BotBypass', function() {
	describe('isUrlWhitelisted', function() {
		it('should return true for a whitelisted domain', async function() {
			const result = await background(function(url) {
				return Zotero.BotBypass.isUrlWhitelisted(url);
			}, 'https://www.sciencedirect.com/science/article/pii/S0000000000000000');
			assert.isTrue(result);
		});

		it('should return true for a subdomain of a whitelisted domain', async function() {
			const result = await background(function(url) {
				return Zotero.BotBypass.isUrlWhitelisted(url);
			}, 'https://foo.sciencedirect.com/science/article/pii/S0000000000000000');
			assert.isTrue(result);
		});

		it('should return false for a non-whitelisted domain', async function() {
			const result = await background(function(url) {
				return Zotero.BotBypass.isUrlWhitelisted(url);
			}, 'https://www.example.com/test.pdf');
			assert.isFalse(result);
		});

		it('should return true for a proxied whitelisted domain', async function() {
			const result = await background(function(url) {
				return Zotero.BotBypass.isUrlWhitelisted(url);
			}, 'https://www-sciencedirect-com.proxy.uni.edu/science/article/pii/S0000000000000000');
			assert.isTrue(result);
		});

		it('should return false for a proxied non-whitelisted domain', async function() {
			const result = await background(function(url) {
				return Zotero.BotBypass.isUrlWhitelisted(url);
			}, 'https://www-example-com.proxy.uni.edu/test.pdf');
			assert.isFalse(result);
		});
	});

	describe('isAmazonCaptchaResponse', function() {
		it('should return true for Amazon WAF challenge responses', async function() {
			const result = await background(function() {
				return Zotero.BotBypass.isAmazonCaptchaResponse({
					getResponseHeader: (header) => header.toLowerCase() == 'x-amzn-waf-action' ? 'challenge' : null
				});
			});
			assert.isTrue(result);
		});

		it('should return true for Amazon WAF captcha responses', async function() {
			const result = await background(function() {
				return Zotero.BotBypass.isAmazonCaptchaResponse({
					getResponseHeader: (header) => header.toLowerCase() == 'x-amzn-waf-action' ? 'captcha' : null
				});
			});
			assert.isTrue(result);
		});
	});

	describe('getting past a check', function() {
		let server, baseURL, requests, tab;

		before(async function() {
			server = http.createServer(async (req, res) => {
				if (!req.url.endsWith('.pdf')) {
					res.setHeader('Content-Type', 'text/html');
					res.end('<!DOCTYPE html><title>Article</title>');
					return;
				}
				requests.push(req.headers['sec-fetch-dest']);
				const goesBack = req.url === '/goes-back.pdf';
				const cookie = goesBack ? 'passedGoesBack=1' : 'passed=1';
				if (req.headers.cookie?.includes(cookie)) {
					// Respond after the page has gone back
					if (goesBack) await delay(600);
					res.setHeader('Content-Type', 'application/pdf');
					res.end('%PDF-1.4');
					return;
				}
				// A check that passes by itself and then loads the PDF
				res.setHeader('Content-Type', 'text/html');
				res.end(`<script>
					document.cookie = "${cookie}";
					// PubMed Central goes back in history shortly after reloading
					if (${goesBack}) setTimeout(() => history.back(), 250);
					location.reload();
				</script>`);
			});
			await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
			baseURL = `http://127.0.0.1:${server.address().port}`;
		});

		after(function() {
			server.closeAllConnections();
			server.close();
		});

		beforeEach(async function() {
			requests = [];
			tab = new Tab();
			await tab.init(`${baseURL}/article`);
		});

		afterEach(async function() {
			await tab.close();
		});

		async function run(method, url) {
			return background(async function(method, url, tabId) {
				try {
					return await Zotero.BotBypass[method](url, await browser.tabs.get(tabId));
				}
				catch (e) {
					return e.message;
				}
			}, method, url, tab.tabId);
		}

		it('should load the attachment in the hidden iframe and return its URL', async function() {
			// The iframe is given 5 seconds
			this.timeout(10000);
			const result = await run('passJSDetectionViaHiddenIframe', `${baseURL}/file.pdf`);

			assert.deepEqual(requests, ['iframe', 'iframe']);
			assert.equal(result, `${baseURL}/file.pdf`);
			assert.equal(await tab.runInPage(() => document.querySelectorAll('iframe').length), 0);
		});

		it('should return to the attachment when the page in the popup window goes back', async function() {
			this.timeout(10000);
			const result = await run('passJSDetectionViaWindowPrompt', `${baseURL}/goes-back.pdf`);

			assert.equal(result, `${baseURL}/goes-back.pdf`);
			// The check, the reload that going back cancels, and the second visit
			assert.deepEqual(requests, ['document', 'document', 'document']);
		});
	});
});
