/* Local, opt-in CLI transport. Saving itself uses the normal toolbar action. */

// The functions below run inside a publication tab through
// scripting.executeScript, so each must stay self-contained.

// Collects only bibliographic meta tags and links that look like supplementary
// material: never body text, form values or storage, so a mistaken tab ID
// cannot export a page.
function browserBridgeCollectPage(limits) {
	const clip = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limits.text);
	const meta = [], perName = {};
	let truncated = false;
	for (const element of document.querySelectorAll('meta[name], meta[property]')) {
		const name = (element.getAttribute('name') || element.getAttribute('property')).trim().toLowerCase();
		if (!/^(citation_|dc\.identifier|prism\.doi$)/.test(name)) continue;
		perName[name] = (perName[name] || 0) + 1;
		if (perName[name] > limits.perName || meta.length >= limits.meta) {
			truncated = true;
			continue;
		}
		// A PDF URL can carry a long signature, which fetch --pdf needs whole.
		const content = element.getAttribute('content');
		meta.push([name, name === 'citation_pdf_url' ? String(content || '').trim().slice(0, limits.url) : clip(content)]);
	}
	const supplementary = new RegExp(limits.supplementary, 'i');
	const links = [], seen = new Set();
	for (const anchor of document.querySelectorAll('a[href]')) {
		const href = anchor.href;
		if (!/^https?:/i.test(href) || seen.has(href)) continue;
		// Links to a section of this page, such as a "Supporting Information"
		// heading, are navigation rather than files.
		if (href.split('#')[0] === String(document.URL || '').split('#')[0]) continue;
		const text = clip(anchor.textContent || anchor.getAttribute('aria-label') || anchor.title);
		let path = href;
		try {
			path = decodeURIComponent(new URL(href).pathname);
		}
		catch (_) {}
		if (!supplementary.test(text) && !supplementary.test(path)) continue;
		if (links.length >= limits.links) {
			truncated = true;
			break;
		}
		seen.add(href);
		links.push({text, href});
	}
	return {meta, links, truncated};
}

// Names visible challenge widgets, and reports a Cloudflare interstitial page.
// Hidden widgets, such as reCAPTCHA's invisible badge on ordinary pages, do not
// count, because they ask nothing of the user.
function browserBridgeFindChallenge() {
	const visible = (element) => {
		const box = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		return box.width >= 60 && box.height >= 40 && style.visibility !== 'hidden' && style.display !== 'none';
	};
	const widgets = {
		cloudflare: '.cf-turnstile, iframe[src*="challenges.cloudflare.com"]',
		recaptcha: '.g-recaptcha, iframe[src*="recaptcha"]',
		hcaptcha: '.h-captcha, iframe[src*="hcaptcha"]'
	};
	const markers = Object.keys(widgets).filter(name => [...document.querySelectorAll(widgets[name])]
		.some(element => !element.closest('.grecaptcha-badge') && visible(element)));
	const page = !!document.querySelector('#challenge-form, #challenge-running, #challenge-stage, #cf-challenge-running');
	if (page && !markers.includes('cloudflare')) markers.unshift('cloudflare');
	return {page, markers};
}

// Counts case-insensitive occurrences of a caller's phrase in the page text,
// including collapsed panels, and returns only short excerpts around them.
function browserBridgeFindText(query, limits) {
	const parts = [];
	const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.parentElement?.closest('script, style, noscript, template')) parts.push(node.nodeValue);
	}
	const text = parts.join(' ').replace(/\s+/g, ' ');
	const haystack = text.toLowerCase();
	const needle = query.replace(/\s+/g, ' ').trim().toLowerCase();
	const excerpts = [];
	let count = 0;
	for (let at = haystack.indexOf(needle); at >= 0 && count < limits.count; at = haystack.indexOf(needle, at + needle.length)) {
		count++;
		if (excerpts.length < limits.excerpts) {
			const start = Math.max(0, at - limits.context);
			const end = Math.min(text.length, at + needle.length + limits.context);
			excerpts.push((start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : ''));
		}
	}
	// Links whose text or path holds the phrase, so that fetch can take a file
	// that the supplementary pattern of read does not know. Like read's links,
	// they leave out links to a section of this page.
	const links = [], seen = new Set();
	let linksTruncated = false;
	const here = String(document.URL || '').split('#')[0];
	for (const anchor of document.querySelectorAll('a[href]')) {
		const href = anchor.href;
		if (!/^https?:/i.test(href) || seen.has(href) || href.split('#')[0] === here) continue;
		const label = String(anchor.textContent || anchor.getAttribute('aria-label') || anchor.title || '')
			.replace(/\s+/g, ' ').trim().slice(0, limits.text);
		let path = href;
		try {
			path = decodeURIComponent(new URL(href).pathname);
		}
		catch (_) {}
		if (!label.toLowerCase().includes(needle) && !path.toLowerCase().includes(needle)) continue;
		if (links.length >= limits.links) {
			linksTruncated = true;
			break;
		}
		seen.add(href);
		links.push({text: label, href});
	}
	return {count, excerpts, truncated: count > excerpts.length, links, linksTruncated};
}

class BrowserBridgeTabError extends Error {
	// unanswered marks a script that got no answer in time, as opposed to a tab
	// that the browser itself reports as frozen or discarded.
	constructor(tabId, reason, unanswered = false) {
		super(`Connector tab ${tabId} ${reason}. Activate the tab and inspect it before retrying.`);
		this.tabId = tabId;
		this.unanswered = unanswered;
	}
}

Zotero.BrowserBridge = new class {
	// Link text or path words that publishers use for supplementary files, such as
	// Wiley's "-sup-0001-" names, ACS and PNAS "suppl_file", RSC "suppdata" and
	// Elsevier "mmc1". Springer Nature names every such file "_MOESM<n>_", also
	// where the link text is only "Peer Review File" or "Figure S1". PLOS links
	// a file by its DOI, which ends in ".s001", and MDPI by the article path
	// plus "/s1", in its volume form "/<issn>/<vol>/<issue>/<n>/s1" or its DOI
	// form "/article/10.3390/<id>/s1". Matches are candidates for the caller to
	// verify.
	PAGE_LIMITS = {meta: 400, perName: 50, links: 50, text: 300, url: 4000,
		supplementary: 'supplement|supporting[\\s_-]*info|\\bESI\\b|suppl_file|suppdata|downloadSupplement'
			+ '|\\bmmc\\d+|sup-\\d{3,4}|_si_\\d+|extended[\\s_-]*data|source[\\s_-]*data|appendix'
			+ '|_MOESM\\d+_|\\.s\\d{3}$|/\\d+/\\d+/\\d+/s\\d+$|/article/10\\.\\d{4,9}/[^/]+/s\\d+$'};

	// Query strings and fragments can carry publisher access tokens, as in tab
	// listings, so returned URLs keep only the origin and path.
	_safeURL(value) {
		try {
			const url = new URL(value);
			if (!['http:', 'https:'].includes(url.protocol)) return null;
			return {url: url.origin + url.pathname, hasQuery: !!(url.search || url.hash)};
		}
		catch (_) {
			return null;
		}
	}

	FIND_LIMITS = {excerpts: 10, context: 80, count: 1000, links: 10, text: 300};

	// Naming hints only. Research files frequently have no registered media type.
	FILE_EXTENSIONS = {
		'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf', 'application/msword': 'doc', 'application/vnd.ms-excel': 'xls',
		'application/vnd.ms-powerpoint': 'ppt', 'text/csv': 'csv', 'text/plain': 'txt',
		'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
		'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
	};

	_fileInfo(url, text, type, bytes, pdf) {
		const head = new TextDecoder().decode(bytes.subarray(0, 8192)).replace(/\0/g, '').trimStart();
		const isPDF = new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';
		const zip = head.startsWith('PK\x03\x04');
		const page = head.replace(/^(?:<\?xml[^>]*>\s*|<!--[\s\S]*?-->\s*)+/i, '');
		if (/^<(?:!doctype\s+html|html|head|body|title|form|script|meta|div|h1|iframe|error)\b/i.test(page)
				|| /^(?:access denied|unauthorized|forbidden|(?:please )?(?:sign|log) in|login required)\b/i.test(page)
				|| /^(?:40[134]|50[023]) (?:error|not found|forbidden|bad gateway|service unavailable)\b/i.test(page)
				|| /^\{\s*"(?:error|errors|error_description)"\s*:\s*["[{]/i.test(page)
				|| (!isPDF && !zip && /^(text\/html|application\/xhtml\+xml|application\/problem\+json)$/.test(type))) {
			throw new Error('Connector received a page or error response; check access in the browser');
		}
		if (pdf && !isPDF) throw new Error('Connector expected PDF content for the citation PDF');

		// Never derive names from query parameters or redirects, which can carry credentials.
		// A PLOS file DOI ends in ".s001", which read's pattern matches and which names no file type.
		let path = url.pathname.split('/').pop();
		try { path = decodeURIComponent(path); }
		catch (_) {}
		const names = [text, path].filter(name => name && !/[\\/:?#<>|*"\x00-\x1f]/.test(name)
			&& /\.[a-z0-9]{1,20}$/i.test(name) && !/\.s\d{3}$/i.test(name));
		const magic = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const signature = bytes.length >= 4 ? magic.getUint32(0) : 0;
		// Windows launchers, DOS/PE, ELF and Mach-O. Source files remain data.
		if (names.some(name => /\.(exe|dll|msi|scr|com|lnk|url|desktop|hta|appref-ms|pif|cpl)$/i.test(name))
				|| (bytes[0] === 0x4d && bytes[1] === 0x5a)
				|| [0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(signature)) {
			throw new Error('Connector refused an executable, installer or shortcut');
		}

		const extension = names[0]?.split('.').pop().toLowerCase();
		const byExtension = Object.keys(this.FILE_EXTENSIONS).find(key => this.FILE_EXTENSIONS[key] === extension);
		if (isPDF) type = 'application/pdf';
		// A nameless ZIP container is an archive, unless the server names a format built on one.
		else if (zip && !extension && !['docx', 'xlsx', 'pptx', 'zip'].includes(this.FILE_EXTENSIONS[type])) type = 'application/zip';
		else if (byExtension && (!type || type === 'application/octet-stream'
				|| (zip && ['docx', 'xlsx', 'pptx'].includes(extension))
				|| (signature === 0xd0cf11e0 && ['doc', 'xls', 'ppt'].includes(extension)))) {
			type = byExtension;
		}
		const name = isPDF ? names.find(n => /\.pdf$/i.test(n)) : names[0];
		const fallback = pdf ? 'article.pdf' : 'supplementary.' + (this.FILE_EXTENSIONS[type] || 'bin');
		return {name: name || fallback, contentType: type || 'application/octet-stream'};
	}

	// Use the same cookie sources as attachment saves. Remove the header rule
	// as soon as the response arrives, before the potentially long body read.
	async _openDownload(url, tab, signal) {
		const headers = await Zotero.ItemSaver._attachmentHeaders(url.href, tab);
		if (Zotero.isManifestV3) await Zotero.HTTP._augmentCfCookie(url.href, {headers});
		const page = new URL(tab.url);
		const changes = [{name: 'Referer', value: page.origin === url.origin ? tab.url : page.origin + '/'}];
		if (headers.Cookie) changes.push({name: 'Cookie', value: headers.Cookie});
		const rule = await Zotero.WebRequestIntercept.replaceHeadersDNR(url.href, changes, true);
		try {
			return await fetch(url.href, {credentials: 'include', signal});
		}
		finally {
			await Zotero.WebRequestIntercept.removeRuleDNR(rule);
		}
	}

	// One chunk in flight. Its signed path binds it to this job and offset.
	// A verified reply acknowledges the running digest at exactly that length.
	async _uploadChunk(jobId, offset, bytes) {
		const config = this._config;
		const ack = await this._send(config, 'PUT', '/files/' + jobId + '/' + offset, bytes,
			{'Content-Type': 'application/octet-stream', 'X-Bridge-Client': config.client}, 60000);
		if (ack.size !== offset + bytes.length || !/^[a-f0-9]{64}$/.test(ack.sha256)) {
			throw new Error('Connector received an invalid chunk acknowledgement');
		}
		return {size: ack.size, sha256: ack.sha256};
	}

	// Coalesce small network reads for loopback throughput, but flush slow
	// responses periodically once enough bytes have arrived for inspection.
	async *_downloadChunks(reader) {
		const buffer = new Uint8Array(1024 * 1024);
		let used = 0, last = Date.now();
		while (true) {
			const {done, value} = await reader.read();
			if (done) break;
			let pos = 0;
			while (pos < value.length) {
				const count = Math.min(buffer.length - used, value.length - pos);
				buffer.set(value.subarray(pos, pos + count), used);
				used += count;
				pos += count;
				if (used === buffer.length || (used >= 8192 && Date.now() - last > 5000)) {
					yield buffer.subarray(0, used);
					used = 0;
					last = Date.now();
				}
			}
		}
		if (used) yield buffer.subarray(0, used);
	}

	async _streamDownload(response, url, text, pdf, context) {
		if (!response.ok || response.status === 206 || response.headers.has('Content-Range')) {
			throw new Error('Connector could not download this file (HTTP ' + response.status + ')');
		}
		if (!response.body) throw new Error('Connector received an empty file');
		const media = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
		const type = /^[\w.+-]+\/[\w.+-]+$/.test(media) ? media : '';
		const length = response.headers.get('Content-Length');
		let info, ack = {size: 0};
		for await (const bytes of this._downloadChunks(response.body.getReader())) {
			info ??= this._fileInfo(url, text, type, bytes, pdf);
			context.controller.signal.throwIfAborted();
			ack = await this._uploadChunk(context.jobId, ack.size, bytes);
			context.controller.signal.throwIfAborted();
			context.progress();
		}
		if (!ack.size) throw new Error('Connector received an empty file');
		if (length !== null && !response.headers.has('Content-Encoding') && Number(length) !== ack.size) {
			throw new Error('Connector received an incomplete file');
		}
		return {...info, ...ack};
	}

	// Downloads one link that read or find reported, with the browser's cookies,
	// and streams it to the broker. The caller names a candidate, never a URL, so
	// a token holder can only fetch what the page itself links to. A candidate
	// of find is counted in the links that the same phrase gives on this page.
	async _fetchFile(tab, request, context) {
		let href, text = '';
		if (typeof request.text === 'string') {
			const found = await this._inject(tab, browserBridgeFindText, [request.text, this.FIND_LIMITS]);
			const link = found.links.filter(l => this._safeURL(l.href))[request.candidate];
			href = link?.href;
			text = link?.text || '';
		}
		else {
			const raw = await this._inject(tab, browserBridgeCollectPage, [this.PAGE_LIMITS]);
			if (request.pdf) {
				href = raw.meta.find(([name]) => name === 'citation_pdf_url')?.[1];
			}
			else {
				const link = raw.links.filter(l => this._safeURL(l.href))[request.candidate];
				href = link?.href;
				text = link?.text || '';
			}
		}
		if (!href || !this._safeURL(href)) {
			throw new Error('Connector found no such file on this page; read or find again and pick a listed candidate');
		}
		const url = new URL(href);
		if (url.username || url.password) throw new Error('Connector refused a URL with embedded credentials');
		try {
			const response = await this._openDownload(url, tab, context.controller.signal);
			const file = await this._streamDownload(response, url, text, request.pdf, context);
			return {ok: true, tab: this._tabStatus(tab), source: this._safeURL(href), ...file};
		}
		catch (error) {
			// Never forward a network exception containing a signed URL or response body.
			if (error?.message?.startsWith('Connector ')) throw error;
			throw new Error('Connector could not complete the download; check access, disk space and the broker');
		}
	}

	// Shortens URLs written inside returned text, such as link text that is its
	// own address, to origin and path like every returned URL.
	_scrub(text) {
		return String(text).replace(/https?:\/\/[^\s"'<>]+/gi, (found) => {
			const url = this._safeURL(found);
			return url ? url.url : found;
		});
	}

	// What an exception said, for the caller's diagnosis. A message can quote the
	// URL of a failed request, so its URLs keep only origin and path like every
	// returned URL, and it is cut short, which leaves no room for a response body.
	CAUSE_LIMIT = 300;

	_cause(error) {
		const name = typeof error?.name === 'string' && error.name !== 'Error' ? `${error.name}: ` : '';
		const message = typeof error?.message === 'string' ? error.message : String(error);
		return this._scrub((name + message).replace(/\s+/g, ' ').trim()).slice(0, this.CAUSE_LIMIT);
	}

	// Keeps the whole exception in the Connector's own error log, which stays
	// in the browser. A rejection that is no Error must not break the result.
	_logError(error) {
		try {
			Zotero.logError(error);
		}
		catch (_) {}
	}

	_pageReport(raw) {
		const citation = {};
		for (const [name, value] of raw.meta) {
			const url = /^https?:\/\//i.test(value) ? this._safeURL(value) : null;
			(citation[name] = citation[name] || []).push(url ? url.url : this._scrub(value));
		}
		let doi = null;
		for (const name of ['citation_doi', 'prism.doi', ...Object.keys(citation).filter(n => n.startsWith('dc.identifier'))]) {
			const match = (citation[name] || []).join(' ').match(/\b10\.\d{4,9}\/[^\s"<>]+/);
			if (match) {
				doi = match[0];
				break;
			}
		}
		const pdf = raw.meta.find(([name]) => name === 'citation_pdf_url');
		const supplementary = [];
		for (const link of raw.links) {
			const url = this._safeURL(link.href);
			if (url) supplementary.push({text: this._scrub(link.text), ...url});
		}
		return {citation, doi, pdf: pdf ? this._safeURL(pdf[1]) : null, supplementary, truncated: !!raw.truncated};
	}

	// Requests carry an HMAC under the pairing token instead of the token, and
	// a response counts only with the broker's HMAC proof over this nonce. A
	// process that takes over the port gets neither the token nor any job.
	async _hex(buffer) {
		return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
	}

	async _hmac(token, text) {
		const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token),
			{name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
		return this._hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
	}

	async _send(config, method, path, body, headers, timeout = 10000) {
		const nonce = await this._hex(crypto.getRandomValues(new Uint8Array(16)));
		const stamp = String(Math.floor(Date.now() / 1000));
		const digest = await this._hex(await crypto.subtle.digest('SHA-256', body));
		const signature = await this._hmac(config.token,
			['zotero-browser-request', method, path, stamp, nonce, digest].join('\n'));
		const response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
			method, redirect: 'error', credentials: 'omit', body: method === 'GET' ? undefined : body, signal: AbortSignal.timeout(timeout),
			headers: {...headers, 'Authorization': `Bridge ${signature}`, 'X-Bridge-Time': stamp,
				'X-Bridge-Nonce': nonce, 'X-Bridge-Body-SHA256': digest}
		});
		const text = await response.text();
		const replyDigest = await this._hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
		const proof = await this._hmac(config.token,
			['zotero-browser-response', nonce, response.status, replyDigest].join('\n'));
		if (response.headers.get('X-Bridge-Proof') !== proof) {
			throw new Error('Browser bridge response is not from the paired broker');
		}
		if (!response.ok) {
			const error = new Error(`Browser bridge HTTP ${response.status}`);
			error.status = response.status;
			throw error;
		}
		return JSON.parse(text);
	}

	async request(config, path, data) {
		const body = new TextEncoder().encode(data === undefined ? '' : JSON.stringify(data));
		return this._send(config, data === undefined ? 'GET' : 'POST', path, body, {'Content-Type': 'application/json'});
	}

	async _getTab(id) {
		try {
			return await browser.tabs.get(id);
		}
		catch (_) {
			throw new Error('Select an open tab; no tab has this ID, so list them with zotero-browser tabs');
		}
	}

	_tabStatus(tab) {
		// A new tab has no URL until its first navigation commits, which a slow
		// redirect can put off past the readiness budget. It is still loading.
		if (!/^https?:/.test(tab.url || '')) {
			return {id: tab.id, title: tab.title, url: null, state: 'loading', translators: [], isPDF: false};
		}
		const url = new URL(tab.url);
		const info = Zotero.Connector_Browser.getTabInfo(tab.id);
		const translators = info.translators || [];
		return { id: tab.id, title: tab.title, url: url.origin + url.pathname,
			state: this._challengeTitle(tab.title, translators.length || info.isPDF) ? 'needs_user_action'
				: (tab.status === 'complete' && (info.detectionDone || info.isPDF || info.uninjectable) ? 'ready' : 'loading'),
			translators: translators.map(t => t.label), isPDF: !!info.isPDF };
	}

	// A title that is nothing but a challenge page's own, such as Cloudflare's
	// "Just a moment...", holds the page. Challenge words elsewhere in a title
	// hold it only when no translator or PDF was detected, since an article can
	// be about CAPTCHAs or access control and then carries its own title.
	_challengeTitle(title, recognized) {
		const text = String(title || '').replace(/\s+/g, ' ').trim();
		if (/^(just a moment(\.\.\.|…)?|attention required!?( \| cloudflare)?|access denied|verify you are (a )?human|security check|robot check|are you a robot\??|captcha)$/i.test(text)) {
			return true;
		}
		return !recognized && /just a moment|attention required|access denied|verify (you|that)|captcha|security check|robot check/i.test(text);
	}

	// Adds the page's own challenge widgets to the title check. A widget beside a
	// detected translator, such as a login form's CAPTCHA on an article page, is
	// reported but does not hold the save; an interstitial page always does.
	async _pageState(tab) {
		this._requireLiveTab(tab);
		const page = this._tabStatus(tab);
		if (page.state === 'needs_user_action' || page.isPDF || !page.url) return page;
		const found = await this._inject(tab, browserBridgeFindChallenge, [], true);
		if (!found) return page;
		if (found.markers.length) page.challengeMarkers = found.markers;
		if (found.page || (found.markers.length && !page.translators.length)) page.state = 'needs_user_action';
		return page;
	}

	_requireLiveTab(tab) {
		if (tab.discarded || tab.frozen) {
			throw new BrowserBridgeTabError(tab.id, tab.discarded ? 'was discarded' : 'is frozen');
		}
	}

	// A tab may freeze after tabs.get(), or the browser may omit the flag.
	// Race only read-only scripts. A late result must never resume a save.
	async _inject(tab, func, args = [], optional = false) {
		this._requireLiveTab(tab);
		let timer;
		try {
			const script = browser.scripting.executeScript({target: {tabId: tab.id}, func, args});
			const deadline = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new BrowserBridgeTabError(tab.id, 'did not respond', true)), 5000);
			});
			const result = (await Promise.race([script, deadline]))?.[0]?.result;
			if (result) return result;
		}
		catch (error) {
			if (error instanceof BrowserBridgeTabError) throw error;
			// The browser can deny script access, for example in its PDF viewer.
		}
		finally {
			clearTimeout(timer);
		}
		if (!optional) throw new Error('Connector could not read this page; inspect the tab in the browser');
	}

	async _openOrGet(request, context) {
		let tab;
		if (request.url) {
			const url = new URL(request.url);
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
				throw new Error('Select an HTTP(S) publication URL without credentials');
			}
			// A URL opens in an inactive tab unless the caller asks for the foreground,
			// so reading a page does not put it in front of the user.
			tab = await browser.tabs.create({url: request.url, active: request.background === false});
			context.createdTabId = tab.id;
		}
		else {
			tab = await this._getTab(request.tab_id);
		}
		const seconds = request.ready_timeout ?? 30;
		if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0.5 || seconds > 120) {
			throw new Error('ready_timeout must be between 0.5 and 120 seconds');
		}
		const needsTranslator = request.action === 'save' && request.require_pdf !== false;
		// The budget also ends by the clock, because an unanswered page script
		// takes far longer than one turn of this loop.
		const end = Date.now() + seconds * 1000;
		for (let n = 0; n < Math.ceil(seconds * 4) && Date.now() < end; n++) {
			tab = await browser.tabs.get(tab.id);
			this._requireLiveTab(tab);
			if (/^https?:/.test(tab.url)) {
				let page = this._tabStatus(tab);
				if (page.state === 'ready') {
					try {
						page = await this._pageState(tab);
					}
					catch (error) {
						// A tab this job has just opened can be too busy to answer
						// while it loads or navigates on, so it is not ready yet
						// rather than stopped, until the budget ends. An existing
						// tab that stays silent has more likely been frozen.
						if (!error.unanswered || context.createdTabId !== tab.id || Date.now() >= end) throw error;
						page.state = 'loading';
					}
				}
				// An empty detection callback can precede late metadata or a frame's
				// translator. Page readiness alone is insufficient for a PDF save.
				if (page.state === 'ready' && (!needsTranslator || page.isPDF || page.translators.length)) return tab;
			}
			await new Promise(resolve => setTimeout(resolve, 250));
		}
		return tab;
	}

	// Runs an action that must wait until its job's result reached the broker.
	async _runAfterReport(jobId) {
		const after = this._afterReport;
		if (!after || after.jobId !== jobId) return;
		this._afterReport = null;
		try {
			await after.run();
		}
		catch (_) {
			// The result already went out; the caller checks the browser state.
		}
	}

	// Fetch resets its own idle timer after each upload acknowledgement.
	// Other jobs have a fixed deadline. The broker hands out the next
	// job only after this one's result, so a save that never settles, such as
	// a message the page never answers, would otherwise hold every later job.
	// It is generous because a save can wait for publisher retries or for the
	// user to pick items. Running out does not stop the save, which may still
	// finish, so the result says that its outcome is unknown.
	JOB_DEADLINE = 10 * 60 * 1000;

	async execute(request, jobId) {
		const context = {activated: new Set(), jobId};
		const onActivated = ({tabId}) => context.activated.add(tabId);
		browser.tabs.onActivated.addListener(onActivated);
		let timer;
		const deadline = new Promise((_, reject) => {
			if (request.action === 'fetch') {
				Zotero.Connector_Browser.setKeepServiceWorkerAlive(true);
				// The Connector's keep-alive gives up once its counter has been up for
				// an hour, and a stream makes no extension call that would keep a
				// Manifest V3 worker running. The stall timer below bounds this one.
				context.keepAlive = setInterval(() => browser.runtime.getPlatformInfo().catch(() => {}), 20000);
				context.controller = new AbortController();
				context.progress = () => {
					clearTimeout(timer);
					timer = setTimeout(() => reject(new Error('Connector stopped a stalled download')), 120000);
				};
				context.progress();
				return;
			}
			timer = setTimeout(() => reject(Object.assign(new Error('job deadline'), {code: 'job_deadline'})), this.JOB_DEADLINE);
		});
		try {
			const result = await Promise.race([this._execute(request, context), deadline]);
			if (result.tab) result.tab.createdByRequest = context.createdTabId === result.tab.id;
			if (request.close_on_success && result.tab) {
				result.tab.closed = false;
				if (!result.ok) result.tab.closeReason = 'save_not_confirmed';
				else if (context.createdTabId !== result.tab.id) result.tab.closeReason = 'existing_tab';
				else {
					try {
						const tab = await browser.tabs.get(context.createdTabId);
						// A person's use of the tab comes first, so that a caller who closes
						// the tabs kept for resolver PDFs can tell which ones to leave alone.
						if (context.activated.has(tab.id) || tab.active || tab.pinned || tab.url !== context.savedURL) {
							result.tab.closeReason = 'tab_changed_or_activated';
						}
						// The page can still give the publisher's PDF, for example after a sign-in.
						else if (result.items?.some(item => item.attachments?.some(a => a.stored && a.fromResolver))) {
							result.tab.closeReason = 'pdf_from_resolver';
						}
						else {
							await browser.tabs.remove(tab.id);
							result.tab.closed = true;
						}
					}
					catch (_) {
						// Cleanup must not turn a confirmed save into a retryable failure.
						result.tab.closeReason = 'cleanup_unavailable';
					}
				}
			}
			return result;
		}
		catch (error) {
			if (error instanceof BrowserBridgeTabError) {
				// Only page checks before a write can produce this error.
				return {ok: false, state: 'loading', waitingFor: 'tab', error: error.message,
					tab: {id: error.tabId, state: 'loading', createdByRequest: context.createdTabId === error.tabId, closed: false}};
			}
			if (error?.code === 'job_deadline') {
				// The abandoned job keeps its tab: it is neither closed nor reused.
				const id = context.createdTabId ?? request.tab_id;
				return {ok: false, state: 'outcome_unknown',
					...(id === undefined ? {} : {tab: {id, createdByRequest: context.createdTabId !== undefined, closed: false}}),
					error: `Connector stopped waiting for this job after ${this.JOB_DEADLINE / 60000} minutes; it may still finish, so inspect this tab and Zotero before retrying`};
			}
			if (context.createdTabId === undefined) throw error;
			this._logError(error);
			return {ok: false, state: 'outcome_unknown',
				tab: {id: context.createdTabId, createdByRequest: true, closed: false},
				error: 'Connector could not complete the request; inspect this tab and Zotero before retrying',
				cause: this._cause(error)};
		}
		finally {
			clearTimeout(timer);
			if (context.controller) {
				clearInterval(context.keepAlive);
				context.controller.abort();
				Zotero.Connector_Browser.setKeepServiceWorkerAlive(false);
			}
			browser.tabs.onActivated.removeListener(onActivated);
		}
	}

	async _execute(request, context) {
		if (request.action === 'reload') {
			// Restarting a browser keeps running the old background code, so a
			// rebuilt Connector needs this reload. It follows the result.
			this._afterReport = {jobId: context.jobId, run: () => browser.runtime.reload()};
			return {ok: true, reloading: true, version: browser.runtime.getManifest().version};
		}
		if (request.action === 'tabs') {
			const tabs = await browser.tabs.query({});
			return { ok: true, tabs: tabs.filter(t => /^https?:/.test(t.url)).map(t => {
				const url = new URL(t.url);
				// Query strings can contain publisher access tokens.
				return { id: t.id, title: t.title, url: url.origin + url.pathname, active: t.active };
			}) };
		}
		if (request.action === 'focus') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			await browser.tabs.update(tab.id, {active: true});
			await browser.windows.update(tab.windowId, {focused: true});
			return {ok: true, tab: this._tabStatus(tab)};
		}
		if (request.action === 'hide') {
			// Minimizing keeps the page and its state in the same process, so
			// focus can show a challenge to the user later without a reload.
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			await browser.windows.update(tab.windowId, {state: 'minimized'});
			const window = await browser.windows.get(tab.windowId);
			return {ok: window.state === 'minimized', tab: this._tabStatus(tab), windowState: window.state,
				...(window.state === 'minimized' ? {} : {error: 'Connector could not minimize the window holding this tab'})};
		}
		if (request.action === 'minimize') {
			// launch hides a browser that it has just started, whose windows
			// hold no publication tab yet, so this covers every window.
			const windows = await browser.windows.getAll({windowTypes: ['normal']});
			for (const window of windows) {
				await browser.windows.update(window.id, {state: 'minimized'});
			}
			const states = await Promise.all(windows.map(window => browser.windows.get(window.id)));
			const visible = states.filter(window => window.state !== 'minimized').length;
			return {ok: visible === 0, windows: windows.length,
				...(visible ? {error: `Connector could not minimize ${visible} of ${windows.length} windows`} : {})};
		}
		if (request.action === 'close') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			const page = this._tabStatus(tab);
			const windows = await browser.windows.getAll({windowTypes: ['normal']});
			const windowTabs = await browser.tabs.query({windowId: tab.windowId});
			if (windows.length < 2 && (request.window || windowTabs.length < 2)) {
				// Closing the last window quits the browser and the Connector in it,
				// so the result goes to the broker first and the window closes after.
				this._afterReport = {jobId: context.jobId, run: () => browser.windows.remove(tab.windowId)};
				return {ok: true, tab: {...page, closed: false}, browserClosing: true,
					window: {closed: false, tabCount: windowTabs.length}};
			}
			if (request.window) {
				await browser.windows.remove(tab.windowId);
				return {ok: true, tab: {...page, closed: true}, window: {closed: true, tabCount: windowTabs.length}};
			}
			await browser.tabs.remove(tab.id);
			return {ok: true, tab: {...page, closed: true}};
		}
		if (request.action === 'inspect') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			return {ok: true, tab: await this._pageState(tab)};
		}
		if (request.action === 'read') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			const raw = await this._inject(tab, browserBridgeCollectPage, [this.PAGE_LIMITS]);
			const challenge = await this._inject(tab, browserBridgeFindChallenge);
			return {ok: true, tab: this._tabStatus(tab), page: {...this._pageReport(raw), challengeMarkers: challenge.markers}};
		}
		if (request.action === 'find') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			const found = await this._inject(tab, browserBridgeFindText, [request.text, this.FIND_LIMITS]);
			const links = [];
			for (const link of found.links) {
				const url = this._safeURL(link.href);
				if (url) links.push({text: this._scrub(link.text), ...url});
			}
			return {ok: true, tab: this._tabStatus(tab), query: request.text, ...found,
				excerpts: found.excerpts.map(excerpt => this._scrub(excerpt)), links};
		}
		if (request.action === 'fetch') {
			const tab = await this._getTab(request.tab_id);
			if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
			return this._fetchFile(tab, request, context);
		}
		if (request.action === 'open') {
			return {ok: true, tab: await this._pageState(await this._openOrGet(request, context))};
		}
		if (!await Zotero.Connector.checkIsOnline()) {
			throw new Error('Open Zotero desktop before using browser CLI saving');
		}
		const selected = await Zotero.Connector.callMethod('getSelectedCollection', {});
		const target = selected.id ? `C${selected.id}` : `L${selected.libraryID}`;
		if (request.action === 'targets') {
			return { ok: true, selected: target, libraryID: selected.libraryID,
				libraryName: selected.libraryName, targets: selected.targets, capabilities: ['destination', 'ready_timeout', 'hide', 'minimize', 'read', 'find', 'close', 'dom_challenge', 'fetch', 'fetch_stream', 'reload', 'from_resolver'] };
		}
		if (request.action !== 'save') throw new Error('Connector does not support this browser action; update and reload it');
		if (request.target && request.target !== target) {
			throw new Error(`Select ${request.target} in Zotero first (currently ${target}); no save was started`);
		}
		if (!selected.libraryEditable || selected.filesEditable === false) {
			throw new Error('The selected Zotero target does not allow saving files');
		}
		if (request.destination) {
			const destination = selected.targets?.find(t => t.id === request.destination);
			if (!destination || destination.filesEditable !== true) {
				throw new Error('Select a writable destination from browser targets; no save was started');
			}
		}
		if (Zotero.Prefs.get('firstUse')) {
			throw new Error('Complete the Connector first-use prompt with its toolbar button first');
		}
		let tab = await this._openOrGet(request, context);
		if (!/^https?:/.test(tab.url || '')) {
			if (!request.url) throw new Error('Select an HTTP(S) publication tab');
			return {ok: false, tab: this._tabStatus(tab), state: 'loading',
				error: 'Publication page did not load within the readiness budget; inspect this same tab before retrying'};
		}
		// These asynchronous checks can outlive the readiness observation. Read
		// the tab again afterwards so a new challenge/loading state cannot be
		// passed to the toolbar with an earlier ready snapshot.
		const beforeSave = await Zotero.Connector.callMethod('getSelectedCollection', {});
		const beforeTarget = beforeSave.id ? `C${beforeSave.id}` : `L${beforeSave.libraryID}`;
		tab = await browser.tabs.get(tab.id);
		if (!/^https?:/.test(tab.url)) throw new Error('Select an HTTP(S) publication tab');
		const page = await this._pageState(tab);
		context.savedURL = tab.url;
		if (beforeTarget !== target) {
			return {ok:false,tab:page,error:'Zotero target changed while the publication loaded; no save was started'};
		}
		if (page.state !== 'ready') {
			return {ok: false, tab: page, state: page.state,
				error: 'Connector page needs attention or is still loading; resolve it in the browser, then save the same tab ID'};
		}
		const info = Zotero.Connector_Browser.getTabInfo(tab.id);
		if (request.defer_user_action && info.translators?.[0]?.itemType === 'multiple') {
			return {ok: false, tab: page, state: 'needs_user_action',
				error: 'Connector item selection is required; deferred without starting a save'};
		}
		if (request.require_pdf !== false && !info.translators?.length && !info.isPDF) {
			return {ok: false, tab: page, state: 'loading', waitingFor: 'translator',
				error: 'Publication translator was not detected within the readiness budget; inspect this same tab before retrying. It may be slow or unsupported'};
		}
		if (!info.detectionDone && !info.isPDF && !info.uninjectable) {
			throw new Error('Connector detection is not ready; reload the publication tab and retry');
		}
		let saved;
		try {
			saved = await Zotero.Connector_Browser.onZoteroButtonElementClick(tab,
				{ cliSave: true, requirePdf: request.require_pdf !== false });
		}
		catch (error) {
			// Page saving stopped before writing and cleared its session, so the
			// same tab saves again on retry. This is often a page still filling in.
			if (error?.code === 'no_items') {
				return {ok: false, tab: page, state: 'no_items', desktopSaved: false,
					error: 'Connector translator returned no items, so nothing was saved; retry the same tab ID once the page has settled'};
			}
			// The translator failed and, for a PDF save, no webpage item was created
			// in its place. A publisher refusal (403/429) usually affects the next
			// papers too, so callers should stop rather than resubmit.
			if (error?.code === 'translator_failed') {
				const status = Number.isInteger(error.httpStatus) ? error.httpStatus : undefined;
				return {ok: false, tab: page, state: 'translator_failed', httpStatus: status, desktopSaved: false,
					error: status === 403 || status === 429
						? `Connector translator request was refused by the publisher (HTTP ${status}), so nothing was saved; check access or wait before retrying the same tab ID`
						: 'Connector translator failed, so nothing was saved; inspect this same tab before retrying'};
			}
			throw error;
		}
		if (!saved || !saved.sessionID || !saved.desktopSaved) {
			throw new Error('Connector returned no save receipt. The outcome is unknown; inspect Zotero before retrying');
		}
		let after = await Zotero.Connector.callMethod('getSelectedCollection', {});
		let afterTarget = after.id ? `C${after.id}` : `L${after.libraryID}`;
		let result = { ...saved, sessionReused: !!saved.sessionReused, tab: page,
			selectedTarget: afterTarget, libraryID: after.libraryID, libraryName: after.libraryName };
		if (afterTarget !== target || saved.target !== target) {
			return { ...result, ok: false, error: 'Zotero target changed during saving; inspect the saved items before retrying' };
		}
		if (request.destination) {
			result.destination = request.destination;
			result.destinationApplied = false;
			if (saved.sessionReused && saved.target !== request.destination) {
				return {...result, ok: false, error: 'Connector session was already saved; inspect existing items before changing its destination'};
			}
			try {
				if (saved.target !== request.destination) {
					// Move the completed session through the popup's native path. Wait for
					// attachments first so cross-library moves cannot race their uploads.
					await Zotero.Connector.callMethod('updateSession', {
						sessionID: saved.sessionID, target: request.destination,
						tags: saved.sessionTags || [], note: saved.sessionNote || ''
					});
				}
				after = await Zotero.Connector.callMethod('getSelectedCollection', {});
				afterTarget = after.id ? `C${after.id}` : `L${after.libraryID}`;
				result = {...result, selectedTarget: afterTarget, libraryID: after.libraryID, libraryName: after.libraryName};
				if (afterTarget !== request.destination) {
					return {...result, ok: false, error: 'Connector destination confirmation failed; inspect this session before retrying'};
				}
				result.target = request.destination;
				result.destinationApplied = true;
			}
			catch (_) {
				return {...result, ok: false, error: 'Connector destination update failed or is uncertain; items may remain at the initial target'};
			}
		}
		// A translator can create metadata even when every PDF fails. Require a
		// stored PDF for each returned item, not just a candidate URL or link.
		if (request.require_pdf !== false && (!result.items?.length || result.items.some(item =>
			!item.attachments?.some(a => a.mimeType === 'application/pdf' && a.stored === true)))) {
			return { ...result, ok: false, error: 'Metadata may be saved, but a stored PDF was not confirmed for every item' };
		}
		return { ...result, ok: true };
	}

	// Called for every change to extension storage. A change to the pairing ends
	// the wait of an unpaired loop.
	_onStorageChanged(changes, area) {
		if (area !== 'local' || !changes?.browserBridge) return;
		this._pairingChanged = true;
		this._wake?.();
	}

	_untilPairingChanges() {
		if (this._pairingChanged) return Promise.resolve();
		return new Promise(resolve => {
			this._wake = () => {
				this._wake = null;
				resolve();
			};
		});
	}

	async start() {
		if (this.started) return;
		this.started = true;
		while (true) {
			// Without a usable pairing the loop waits for the pairing to change
			// instead of reading storage every second. Each such read is an
			// extension API call, which in a Manifest V3 service worker restarts
			// the idle timer, so the worker of a Connector that never uses the
			// bridge would never sleep.
			let unpaired = false;
			try {
				this._pairingChanged = false;
				const stored = await browser.storage.local.get(['browserBridge', 'browserBridgePending']);
				const config = stored.browserBridge;
				unpaired = !(config?.enabled && /^[A-Za-z0-9_-]{32,}$/.test(config.token)
					&& Number.isInteger(config.port) && config.port > 0 && config.port < 65536);
				if (!unpaired) {
					const status = await this.request(config, '/status');
					let pending = stored.browserBridgePending;
					if (pending && pending.brokerID !== status.brokerID) {
						await browser.storage.local.set({browserBridgeLostReceipt: pending});
						await browser.storage.local.remove('browserBridgePending');
						pending = null;
					}
					if (pending) {
						// A worker restart during a save cannot safely replay the click.
						const result = pending.result || { ok: false,
							error: 'Connector restarted during this save; outcome unknown. Inspect Zotero before retrying' };
						let accepted = true;
						try {
							await this.request(config, `/jobs/${pending.id}`, { client: config.client, result });
						}
						catch (error) {
							// The broker answered and refused this receipt, for example for a
							// job that it had already closed. Sending it again would be
							// refused forever and hold back every later job, so it is set
							// aside like a receipt for a restarted broker.
							if (error?.status !== 400) throw error;
							await browser.storage.local.set({browserBridgeLostReceipt: pending});
							accepted = false;
						}
						await browser.storage.local.remove('browserBridgePending');
						if (accepted) await this._runAfterReport(pending.id);
					}
					this._config = config;
					const response = await this.request(config, '/poll', { client: config.client, fetch_stream: true });
					if (response.protocol !== 2) throw new Error('Unsupported bridge protocol');
					if (response.job) {
						pending = { id: response.job.id, brokerID: response.brokerID };
						await browser.storage.local.set({ browserBridgePending: pending });
						try {
							if (response.job.request.action === 'fetch' && !status.capabilities?.includes('fetch_stream')) {
								throw new Error('Connector needs an updated broker for streaming downloads');
							}
							pending.result = await this.execute(response.job.request, response.job.id);
						}
						catch (error) {
							// The bridge's own instructions pass as they are. Any other
							// message can hold a publisher URL with its query, so a fixed
							// one replaces it, and the original follows as a scrubbed cause.
							const message = typeof error?.message === 'string' ? error.message : '';
							if (/^(Select|Connector|Open|Complete|The selected) /.test(message)) {
								pending.result = {ok: false, error: message};
							}
							else {
								this._logError(error);
								pending.result = {ok: false, cause: this._cause(error),
									error: 'Browser save failed; inspect Connector progress and Zotero before retrying'};
							}
						}
						await browser.storage.local.set({ browserBridgePending: pending });
					}
				}
			}
			catch (_) {
				// Retry transport only. A claimed save is never automatically replayed.
			}
			if (unpaired) await this._untilPairingChanges();
			else await new Promise(resolve => setTimeout(resolve, 1000));
		}
	}
};
// Registered when the background script loads, so that a change to the
// pairing also wakes a Manifest V3 worker that has gone to sleep.
browser.storage?.onChanged?.addListener((changes, area) => Zotero.BrowserBridge._onStorageChanged(changes, area));
Zotero.initDeferred.promise.then(() => Zotero.BrowserBridge.start());
