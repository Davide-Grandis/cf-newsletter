import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractHtmlLinks, extractTextUrls, registrableDomain, reviewContent } from '../shared/link-review';

const links = (html: string) => extractHtmlLinks(html);
const byUrl = (html: string, url: string) => links(html).find((l) => l.url === url)!;

test('links are found with their visible text and destination, including quoted attributes with > inside', () => {
  const [a, b] = links(`<p>Read <a class="x" title="a>b" href="https://news.example.com/story?a=1&amp;b=2">the <b>story</b></a> and <A HREF='https://example.org/'>more</A></p>`);
  assert.deepEqual({ url: a!.url, text: a!.text, domain: a!.domain, flags: a!.flags }, { url: 'https://news.example.com/story?a=1&b=2', text: 'the story', domain: 'news.example.com', flags: [] });
  assert.equal(b!.text, 'more');
});

test('a link whose text names another site is flagged as a mismatch', () => {
  assert.ok(byUrl('<a href="https://evil.example/login">https://www.paypal.com/signin</a>', 'https://evil.example/login').flags.includes('text-mismatch'));
  assert.ok(byUrl('<a href="https://evil.example/">paypal.com</a>', 'https://evil.example/').flags.includes('text-mismatch'));
  assert.deepEqual(byUrl('<a href="https://www.example.co.uk/a">example.co.uk/a</a>', 'https://www.example.co.uk/a').flags, [], 'Same site, different subdomain');
  assert.deepEqual(byUrl('<a href="https://example.com/a">Click here</a>', 'https://example.com/a').flags, []);
});

test('credentials, IP addresses, look-alike domains, ports, shorteners and plain http are flagged', () => {
  const flags = (url: string) => byUrl(`<a href="${url}">x</a>`, url).flags;
  assert.ok(flags('https://paypal.com@evil.example/x').includes('credentials'));
  assert.ok(flags('https://203.0.113.9/x').includes('ip-address'));
  assert.ok(flags('https://0x7f000001/x').includes('ip-address'), 'Hex form is normalised to an address');
  assert.ok(flags('https://xn--pypal-4ve.com/').includes('look-alike'));
  assert.ok(flags('https://pаypal.com/').includes('look-alike'), 'Cyrillic a');
  assert.ok(flags('https://example.com:8443/').includes('unusual-port'));
  assert.ok(flags('https://bit.ly/abc').includes('shortener') && flags('https://go.bit.ly/abc').includes('shortener'));
  assert.ok(flags('http://example.com/').includes('insecure-http'));
  assert.ok(!flags('https://example.com:443/').includes('unusual-port'));
});

test('unsafe schemes are dangerous, mailto and tel are ordinary, fragments and cids are ignored', () => {
  const html = '<a href="javascript:alert(1)">a</a><a href=" JaVaScRiPt:alert(1)">b</a><a href="data:text/html;base64,AAAA">c</a><a href="mailto:a@Example.com?subject=x">d</a><a href="tel:+1555">e</a><a href="#top">f</a><img src="cid:logo"><img src="data:image/png;base64,AA">';
  const found = links(html);
  assert.deepEqual(found.map((l) => [l.scheme, l.flags.join()]), [['javascript', 'dangerous-scheme'], ['javascript', 'dangerous-scheme'], ['data', 'dangerous-scheme'], ['mailto', ''], ['tel', '']]);
  assert.equal(found[3]!.domain, 'example.com');
});

test('links hidden from the reader are flagged, also when an ancestor is hidden', () => {
  const html = '<div style="display:none"><a href="https://a.example/">a</a></div><a style="font-size:0" href="https://b.example/">b</a><span hidden><a href="https://c.example/">c</a></span><p><a href="https://d.example/">d</a></p>';
  const f = Object.fromEntries(links(html).map((l) => [l.domain, l.flags.includes('hidden')]));
  assert.deepEqual(f, { 'a.example': true, 'b.example': true, 'c.example': true, 'd.example': false });
});

test('images, forms and areas are listed; tiny images are tracking pixels; scripts and comments are skipped', () => {
  const html = '<!-- <a href="https://commented.example/"> --><script>var s="<a href=\'https://script.example/\'>"</script><style>a{background:url(https://style.example/)}</style>' +
    '<a href="https://e.example/"><img src="https://img.example/p.png" alt="Pic"></a><img src="https://t.example/p.gif" width="1" height="1"><form action="http://f.example/post"></form><map><area href="https://m.example/" alt="m"></map>';
  const found = links(html);
  assert.deepEqual(found.map((l) => `${l.kind}:${l.domain}`), ['link:e.example', 'image:img.example', 'image:t.example', 'form:f.example', 'link:m.example']);
  assert.equal(found[0]!.text, 'Pic', 'The image alt text is the link text');
  assert.ok(found[2]!.flags.includes('tracking-pixel'));
  assert.ok(found[3]!.flags.includes('insecure-http'));
});

test('malformed and hostile markup does not break the scan', () => {
  assert.doesNotThrow(() => links('<a href="https://x.example/"><<<>>> <a <a href=https://y.example/ >z</a>'.repeat(200)));
  assert.doesNotThrow(() => links('<a href="unterminated'));
  assert.doesNotThrow(() => links('<'));
  assert.equal(links('<a href=https://unquoted.example/x>u</a>')[0]!.domain, 'unquoted.example');
  assert.equal(links('<a href="/relative/path">r</a>')[0]!.flags[0], 'relative');
});

test('plain-text URLs are extracted without trailing punctuation', () => {
  assert.deepEqual(extractTextUrls('See https://a.example/x, and (https://b.example/y). Done: https://c.example/z?q=1!'), ['https://a.example/x', 'https://b.example/y', 'https://c.example/z?q=1']);
});

test('registrable domains handle common two-level suffixes', () => {
  assert.equal(registrableDomain('news.example.com'), 'example.com');
  assert.equal(registrableDomain('shop.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('example.com'), 'example.com');
});

test('the review summarises flags and domains, flagged first, and compares the text part with the HTML', () => {
  const html = '<p>Hello</p><a href="https://good.example/a">Read</a><a href="https://evil.example/">https://good.example/</a>';
  const text = 'Hello\nhttps://good.example/a\nhttps://other.example/surprise';
  const r = reviewContent(html, text);
  assert.equal(r.links[0]!.severity, 'danger', 'Flagged links come first');
  assert.equal(r.links.find((l) => l.url === 'https://other.example/surprise')!.flags.join(), 'only-in-text');
  assert.equal(r.text.onlyInText, 1);
  assert.equal(r.text.onlyInHtml, 1, 'The evil link is missing from the text part');
  assert.deepEqual(r.counts, { danger: 1, warn: 1, info: 0 });
  assert.equal(r.domains[0]!.domain, 'evil.example');
});

test('a plain-text part with different content than the HTML is reported', () => {
  const word = (prefix: string, i: number) => prefix + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26) % 26) + 'xx';
  const long = (prefix: string) => Array.from({ length: 60 }, (_, i) => word(prefix, i)).join(' ');
  assert.equal(reviewContent(`<p>${long('alpha')}</p>`, long('alpha')).text.differs, false);
  const differing = reviewContent(`<p>${long('alpha')}</p>`, long('zulu'));
  assert.equal(differing.text.differs, true);
  assert.ok(differing.text.containment! < 0.5);
  assert.equal(reviewContent('<p>Hi</p>', 'Hi').text.containment, null, 'Too short to judge');
});

test('a plain-text-only campaign lists its text links as ordinary', () => {
  const r = reviewContent('', 'Visit https://a.example/ and http://b.example/');
  assert.deepEqual(r.links.map((l) => [l.domain, l.flags.join()]), [['b.example', 'insecure-http'], ['a.example', '']]);
  assert.equal(r.text.onlyInText, 0);
});

test('a huge list is capped but still counted', () => {
  const html = Array.from({ length: 1000 }, (_, i) => `<a href="https://h${i}.example/">l${i}</a>`).join('');
  const r = reviewContent(html, null);
  assert.equal(r.links.length, 400);
  assert.equal(r.total, 1000);
});

const SUBSTACK = 'https://link.sbstck.com/redirect/24ebccc5-617d?j=abc';

test('a platform click-tracking redirect is informational, not a text mismatch', () => {
  const [l] = links(`<a href="${SUBSTACK}">https://www.redhotcyber.com/post/x/</a>`);
  assert.deepEqual(l!.flags, ['tracking-redirect']);
  assert.equal(l!.severity, 'info');
  assert.equal(reviewContent(`<a href="${SUBSTACK}">https://www.redhotcyber.com/post/x/</a>`, null).counts.danger, 0);
});

test('look-alike hosts, other paths and http do not get the tracking-redirect exemption', () => {
  for (const href of ['https://link.sbstck.com.evil.example/redirect/x', 'https://evilsbstck.com/redirect/x', 'https://link.sbstck.com/other/x', 'http://link.sbstck.com/redirect/x', 'https://notsubstack.com/redirect/x']) {
    const [l] = links(`<a href="${href}">https://www.redhotcyber.com/post/x/</a>`);
    assert.ok(l!.flags.includes('text-mismatch'), href);
    assert.ok(!l!.flags.includes('tracking-redirect'), href);
  }
});

test('a plain-text URL shown as the text of an HTML link is not reported as plain-text only', () => {
  const shown = 'https://www.redhotcyber.com/post/x/';
  const r = reviewContent(`<p>Fonti</p><a href="${SUBSTACK}">${shown}</a>`, `Fonti\n${shown}\n<${SUBSTACK}>`);
  assert.equal(r.text.onlyInText, 0);
  assert.equal(r.links.length, 1);
  assert.equal(r.links[0]!.text, shown);
  assert.equal(reviewContent('<p>Hi</p>', `Hi ${shown}`).text.onlyInText, 1, 'A URL absent from the HTML is still reported');
});

test('the unsubscribe placeholder is an ordinary system link in any of its mangled forms', () => {
  for (const href of ['{{unsubscribe_url}}', 'http://{{unsubscribe_url}}', 'https://{{ unsubscribe_url }}', 'http://%7B%7Bunsubscribe_url%7D%7D']) {
    const [l] = links(`<a href="${href}">qui</a>`);
    assert.deepEqual(l!.flags, ['unsubscribe'], href);
    assert.equal(l!.url, '{{unsubscribe_url}}');
    assert.equal(l!.domain, '');
    assert.equal(l!.severity, 'info');
  }
  const r = reviewContent('<a href="http://{{unsubscribe_url}}">qui</a>', 'qui http://{{unsubscribe_url}}');
  assert.deepEqual(r.counts, { danger: 0, warn: 0, info: 1 });
  assert.equal(r.text.onlyInText, 0);
  assert.equal(r.domains.length, 0);
  assert.ok(links('<a href="http://unsubscribe_url.evil.example/">x</a>')[0]!.flags.includes('insecure-http'), 'Look-alikes are still analysed');
});
