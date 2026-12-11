'use strict';

/**
 * Formatting for Scripture and for Discord habits: bold italics that nest,
 * _italics_ inside a line, backslash escapes, stars that must touch a word,
 * a Scripture quote with its source line, references in brackets, the
 * divine name in small capitals, and Greek and Hebrew words; and what all
 * of that must leave alone: names, emoji, times, other scripts, the shrug.
 *
 *   node --test test/scriptureFormatting.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MODULES = ['app-utilities.js', 'app-message-content.js', 'app-context.js'].map(name => ({
  name,
  source: fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8'),
}));

function fakeElement() {
  let text = '';
  return {
    set textContent(v) { text = String(v); },
    get textContent() { return text; },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  };
}

function loadApp(lang = 'en-US') {
  const sandbox = {
    document: { documentElement: { lang }, querySelectorAll: () => [], createElement: () => fakeElement() },
    navigator: { languages: [lang] },
    location: { href: 'https://haven.example/app', origin: 'https://haven.example' },
    setInterval: () => 0, clearInterval: () => {},
    Intl, Date, Number, Math, JSON, String, Array, Object, RegExp, Error, URL,
    t: (key) => key,
    console,
  };
  const methods = {};
  for (const mod of MODULES) {
    const context = vm.createContext({ module: { exports: {} }, exports: {}, ...sandbox });
    vm.runInContext(mod.source.replace(/^export default/m, 'module.exports ='), context, { filename: mod.name });
    Object.assign(methods, context.module.exports);
  }
  const app = Object.create(methods);
  app.user = { id: 1, username: 'tester' };
  app.channels = [];
  app.channelMembers = [];
  app._nicknames = {};
  return app;
}

const app = loadApp();
const fmt = (s) => app._formatContent(s);

test('***bold italic*** nests its tags', () => {
  assert.equal(fmt('***both***'), '<strong><em>both</em></strong>');
});

test('_italic_ works inside a line, and snake_case stays as typed', () => {
  assert.equal(fmt('an _underscore italic_ here'), 'an <em>underscore italic</em> here');
  assert.equal(fmt('my_var_name and snake_case'), 'my_var_name and snake_case');
  assert.equal(fmt('__underline__'), '<u>underline</u>');
});

test('a star must touch a word to open or close italics', () => {
  assert.equal(fmt('5 * 3 = 15 and *word* later'), '5 * 3 = 15 and <em>word</em> later');
  const list = fmt('* item with *emph* inside\n* second item');
  assert.ok(list.includes('<li>item with <em>emph</em> inside</li>'), list);
});

test('a backslash shows a formatting mark as typed', () => {
  assert.equal(fmt('\\*not italic\\*'), '*not italic*');
  assert.equal(fmt('\\# not a heading'), '# not a heading');
  assert.equal(fmt('\\> not a quote'), '&gt; not a quote');
  assert.equal(fmt('`\\*in code\\*`'), '<code class="inline-code">\\*in code\\*</code>');
});

test('a quote ending in a reference is set as Scripture, with its source', () => {
  const html = fmt('> In the beginning was the Word,\n> and the Word was with **God**.\n> [John 1:1]');
  assert.ok(html.startsWith('<blockquote class="chat-blockquote chat-blockquote-scripture">'), html);
  assert.ok(html.includes('<div class="chat-blockquote-cite"><cite class="scripture-ref">[John 1:1]</cite></div>'), html);
  assert.ok(html.includes('<strong>God</strong>'), html);
  const plain = fmt('> just a quote\n> [not a ref]');
  assert.ok(plain.startsWith('<blockquote class="chat-blockquote">'), plain);
  assert.ok(!plain.includes('chat-blockquote-cite'), plain);
});

test('references in brackets become citations; other brackets stay', () => {
  for (const ref of ['John 1:14', 'Luke 12:47-48', 'Luke 16:24, 27-28', 'Luke 12:58-59; Matthew 5:26',
    '1 Corinthians 15:3-4', 'Jude 7', 'John 1:14, KJV', 'John 3:16 (KJV)', 'Song of Songs 2:1', '2 Pet. 1:4',
    'Psalm 23', 'Gen 2:7', '1 Tim 3', 'Rom 8:28—30']) {
    assert.equal(fmt(`see [${ref}] here`), `see <cite class="scripture-ref">[${ref}]</cite> here`, ref);
  }
  for (const other of ['1', 'Part 2', 'Note 1:2', 'citation needed', 'sic', '12:30', '10:30-11:00', '12:30, EST',
    'Gen 2', 'Song 2', 'Ex 1', 'Mark 2', 'Matt 2', 'Josh 3', 'Mark 2:30 PM', 'John 5:00']) {
    assert.equal(fmt(`see [${other}] here`), `see [${other}] here`, other);
  }
  assert.ok(fmt('[John 1:14](https://example.com/j)').includes('<a href="https://example.com/j"'));
});

test('chapter and verse alone count only after a reference with its book', () => {
  assert.equal(fmt('Pilate asks [John 18:33]; Jesus answers [18:34].'),
    'Pilate asks <cite class="scripture-ref">[John 18:33]</cite>; Jesus answers <cite class="scripture-ref">[18:34]</cite>.');
  assert.equal(fmt('lunch at [12:30] then [18:34]'), 'lunch at [12:30] then [18:34]');
  assert.equal(fmt('see [John 3:16] at [7:30 PM] or [12:30, EST]'),
    'see <cite class="scripture-ref">[John 3:16]</cite> at [7:30 PM] or [12:30, EST]');
  for (const last of ['[12:30]', '[18:34]', '[Gen 2]']) {
    const html = fmt(`> did you finish the report?\n> ${last}`);
    assert.ok(html.startsWith('<blockquote class="chat-blockquote">') && !html.includes('chat-blockquote-cite'), html);
  }
});

test('LORD and GOD are set in small capitals, unless the line shouts', () => {
  assert.equal(fmt('The LORD make his face shine'), 'The L<span class="divine-name">ORD</span> make his face shine');
  assert.equal(fmt('the Lord GOD'), 'the Lord G<span class="divine-name">OD</span>');
  assert.ok(fmt("the LORD'S passover").includes('L<span class="divine-name">ORD&#39;S</span>'));
  assert.equal(fmt('THE LORD IS GOOD'), 'THE LORD IS GOOD');
  assert.equal(fmt('THERE IS A GOD'), 'THERE IS A GOD');
  assert.equal(fmt('O LORD'), 'O LORD');
  assert.ok(fmt('the LORD JEHOVAH is my strength').includes('J<span class="divine-name">EHOVAH</span>'));
  assert.equal(fmt('`LORD`'), '<code class="inline-code">LORD</code>');
  assert.equal(fmt('LORDS and GODLY'), 'LORDS and GODLY');
  assert.ok(fmt('O LORD, how manifold').includes('L<span class="divine-name">ORD</span>'));
  assert.ok(fmt('the **LORD** is near').includes('<strong>L<span class="divine-name">ORD</span></strong>'));
});

test('GOD and LORD in ordinary chat stay as typed; a Scripture quote sets them all', () => {
  for (const s of ['I swear to GOD', 'oh my GOD', 'LORD of the Rings', 'a Sith LORD', 'GOD tier', 'he is a GOD']) {
    assert.equal(fmt(s), s, s);
  }
  const quote = fmt('> LORD, thou hast been our dwelling place\n> in all generations.\n> [Psalm 90:1]');
  assert.ok(quote.includes('L<span class="divine-name">ORD</span>, thou'), quote);
  app.channelMembers = [{ id: 2, username: 'LORD', loginName: 'LORD' }];
  try {
    const html = fmt('hey @LORD, the LORD is near; ask the @LORD');
    assert.ok(html.includes('data-mention-user="2">@LORD</span>, the'), html);
    assert.ok(html.endsWith('data-mention-user="2">@LORD</span>'), html);
    assert.ok(html.includes('the L<span class="divine-name">ORD</span> is near'), html);
  } finally {
    app.channelMembers = [];
  }
});

test('Greek and Hebrew words carry their language', () => {
  const html = fmt('the word ἀγάπη (*agapē*) and קָרַן in a line');
  assert.ok(html.includes('<span class="script-greek" lang="grc">ἀγάπη</span>'), html);
  assert.ok(html.includes('<span class="script-hebrew" lang="he">קָרַן</span>'), html);
  assert.ok(html.includes('<em>agapē</em>'), html);
  const phrase = fmt('John 1:1 reads Ἐν ἀρχῇ ἦν ὁ λόγος, καὶ in the Greek');
  assert.equal((phrase.match(/script-greek/g) || []).length, 1, phrase);
  assert.ok(fmt('Jesus says ἀλλ’ ἐγὼ λέγω ὑμῖν in the sermon on the mount')
    .includes('<span class="script-greek" lang="grc">ἀλλ’ ἐγὼ λέγω ὑμῖν</span>'));
  assert.ok(fmt('I said Ευχαριστώ πολύ to them all after the long meeting')
    .includes('<span class="script-greek" lang="el">Ευχαριστώ πολύ</span>'));
  assert.ok(fmt('acronym צה"ל and ג\'ירפה in English text')
    .includes('<span class="script-hebrew" lang="he">צה&quot;ל</span> and <span class="script-hebrew" lang="he">ג&#39;ירפה</span>'));
});

test('Hebrew is not isolated, so a phrase keeps the paragraph\'s own order', () => {
  const html = fmt('He said in Hebrew: שלום! מה שלומך? and then went on in English');
  assert.ok(!html.includes('<bdi') && !html.includes('dir='), html);
  assert.ok(html.includes('<span class="script-hebrew" lang="he">שלום</span>!'), html);
});

test('a message written in Greek or Hebrew, or maths letters, stay as typed', () => {
  for (const s of ['Καλημέρα! Τι κάνεις; Έχω 12 βιβλία.', 'שלום! מה שלומך? יש לי 12 ספרים.', 'π r² and Δt = 5',
    'angles θ, φ and the constant π, a 5 μΩ resistor, the ΔΔG value', 'a GΔΔΔ term']) {
    assert.equal(fmt(s), s, s);
  }
  // A link's address is not the message's writing.
  const url = 'https://example.com/some/very/long/path/here';
  assert.equal(fmt(`Καλημέρα! Δες αυτό ${url}`), `Καλημέρα! Δες αυτό <a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`);
});

test('a backslash inside a link stays part of the address', () => {
  assert.ok(fmt('[link](https://example.com/a\\*b)').includes('href="https://example.com/a\\*b"'));
});

test('the shrug keeps its arm, and a spoiler may end in a backslash', () => {
  assert.equal(fmt('¯\\_(ツ)_/¯'), '¯\\_(ツ)_/¯');
  assert.equal(fmt('see _this_ ¯\\_(ツ)_/¯ and _that_'), 'see <em>this</em> ¯\\_(ツ)_/¯ and <em>that</em>');
  assert.equal(fmt('path: ||C:\\temp\\|| ok'), 'path: <span class="spoiler">C:\\temp\\</span> ok');
  assert.equal(fmt('\\|\\|not a spoiler\\|\\|'), '||not a spoiler||');
});

test('underscores in names, emoji and other scripts never turn italic', () => {
  for (const s of ['мой_файл_тест', '会议记录_2024_最终版.docx', 'café_au_lait_', 'ಠ_ಠ ಠ_ಠ']) {
    assert.equal(fmt(s), s, s);
  }
  app.channelMembers = [{ id: 5, username: '_bob', loginName: '_bob' }];
  app.customEmojis = [{ name: 'שלום_עולם', url: '/uploads/a1.png' }, { name: 'GOD__mode', url: '/uploads/a5.png' }];
  try {
    const said = fmt('@_bob said hi_');
    assert.ok(said.includes('data-mention-user="5">@_bob</span> said hi_'), said);
    assert.equal(fmt('x :שלום_עולם: y'), 'x <img src="/uploads/a1.png" alt=":שלום_עולם:" title=":שלום_עולם:" class="custom-emoji"> y');
    assert.equal(fmt('x :GOD__mode: y'), 'x <img src="/uploads/a5.png" alt=":GOD__mode:" title=":GOD__mode:" class="custom-emoji"> y');
  } finally {
    app.channelMembers = [];
    app.customEmojis = [];
  }
});

test('a tag that closes out of order stops the Scripture marks', () => {
  assert.ok(!fmt('c#ff0000 red [x#c O LORD](https://example.com)').includes('divine-name'));
  const html = fmt('> c#ff0000 The LORD is my shepherd\n> [Psalm 23:1]\nI swear to GOD #c');
  assert.ok(html.includes('The L<span class="divine-name">ORD</span> is'), html);
  assert.ok(html.includes('I swear to GOD'), html);
});

test('a line break or a block starts a new run of words', () => {
  assert.ok(fmt('Amen\nO LORD, hear my prayer').includes('O L<span class="divine-name">ORD</span>'));
  assert.ok(fmt('x\n- a\nthe LORD').endsWith('the L<span class="divine-name">ORD</span>'));
  const quote = fmt('From the KJV:\n> LORD, thou hast been our dwelling place.\n> [Psalm 90:1]');
  assert.ok(quote.includes('body">L<span class="divine-name">ORD</span>, thou'), quote);
});

test('_italic_ never reaches across a tag made before it', () => {
  assert.equal(fmt('omg *_* so cute *_*'), 'omg <em>_</em> so cute <em>_</em>');
  assert.equal(fmt('_hint ||the killer_ is the butler||'), '_hint <span class="spoiler">the killer_ is the butler</span>');
});

test('a /me ending in a backslash stays an action, and two backslashes show one', () => {
  assert.equal(fmt('_tester copied it to C:\\temp\\_'), '<em class="action-text">tester copied it to C:\\temp\\</em>');
  assert.equal(fmt('\\\\*x*'), '\\<em>x</em>');
});

test('a code block label and a timestamp stay as typed', () => {
  assert.ok(!fmt('O Lord\n```JEHOVAH\nlet x = 1\n```').includes('divine-name'));
  const greek = loadApp('el-GR')._formatContent('<t:1780853820:D> is when the long meeting starts for everyone here');
  assert.ok(greek.includes('<time') && !greek.includes('script-greek'), greek);
});

test('long messages render quickly', () => {
  for (const s of ['a'.repeat(1336) + ' GOD'.repeat(166), 'the LORD '.repeat(3000), '*a '.repeat(33334), '_a '.repeat(33334), '***a '.repeat(20000),
    '> x\n> [a' + ' '.repeat(99980) + 'b]', '@here\\*'.repeat(14285), '\\*'.repeat(50000)]) {
    const start = process.hrtime.bigint();
    fmt(s);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 250, `${s.slice(0, 12)}... took ${ms.toFixed(0)} ms`);
  }
});

test('nothing changes inside a link or code', () => {
  const html = fmt('```\n[John 1:1] LORD ἀγάπη\n```');
  assert.ok(!html.includes('scripture-ref') && !html.includes('divine-name') && !html.includes('script-greek'), html);
});
