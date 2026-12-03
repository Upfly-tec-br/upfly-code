// Upfly Code - extensão embutida.
// Deixa o editor simples para qualquer pessoa: página inicial com botões
// grandes, chat do Claude sempre à direita, terminal embaixo, atalhos em
// português e aviso de atualização (GitHub Releases).
'use strict';

const vscode = require('vscode');
const https = require('https');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_EXT = 'anthropic.claude-code';
const PTBR_EXT = 'MS-CEINTL.vscode-language-pack-pt-BR';
const ICONS_EXT = 'PKief.material-icon-theme';
// O próprio Claude devolve a conversa da barra lateral se ela teve mensagem
// nos últimos 10 minutos. Antes disso, deixamos com ele (evita conversa duplicada).
const CLAUDE_SELF_RESTORE_MS = 9 * 60 * 1000;
const UPDATE_EVERY_MS = 60 * 60 * 1000; // 1 hora
const isMac = process.platform === 'darwin';
const MOD = isMac ? 'Cmd' : 'Ctrl';

let ctx;
let pkg;
let statusUpdate;
let homePanel;
let lastUpdateCheck = 0;
let pendingUpdate = null;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function currentVersion() { return (pkg && pkg.version) || '0.0.0'; }

function isNewer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http:') ? http : https;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'UpflyCode', Accept: 'application/vnd.github+json' },
      timeout: 15000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(getJson(res.headers.location));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Os IDs dos comandos da extensão do Claude mudam entre versões: procuramos
// pelo nome, na ordem de preferência.
async function findCommand(patterns) {
  const all = await vscode.commands.getCommands(true);
  for (const p of patterns) {
    const hit = all.find((c) => p.test(c));
    if (hit) return hit;
  }
  return null;
}

function claudeInstalled() { return !!vscode.extensions.getExtension(CLAUDE_EXT); }

function hasFolder() {
  return !!(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length);
}

function setting(key, def) { return vscode.workspace.getConfiguration('upfly').get(key, def); }

function nonce() {
  let s = '';
  const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += c.charAt(Math.floor(Math.random() * c.length));
  return s;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------
async function installExtension(id, label) {
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: label,
  }, async () => {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', id);
  });
}

async function ensureClaude({ interactive } = {}) {
  if (claudeInstalled()) return true;
  try {
    await installExtension(CLAUDE_EXT, 'Preparando o chat do Claude (só na primeira vez)...');
    return true;
  } catch (e) {
    const again = 'Tentar de novo';
    const pick = await vscode.window.showWarningMessage(
      'Não foi possível instalar o chat do Claude agora. Confira sua internet.',
      again);
    if (pick === again) return ensureClaude({ interactive });
    return false;
  }
}

async function openClaude() {
  if (!claudeInstalled()) {
    const ok = await ensureClaude({ interactive: true });
    if (!ok) return;
    // A extensão recém-instalada leva um instante para registrar os comandos.
    await new Promise((r) => setTimeout(r, 1500));
  }
  const cmd = await findCommand([
    /^claude-vscode\..*sidebar.*open/i,
    /^claude-vscode\..*open.*sidebar/i,
    /^claude-vscode\.sidebar/i,
    /^claude-vscode\..*focus/i,
    /^claude-vscode\..*editor.*open/i,
    /^claude-vscode\..*open/i,
  ]);
  if (cmd) {
    try { await vscode.commands.executeCommand(cmd); return; } catch (_) { /* tenta abaixo */ }
  }
  // Último recurso: mostra a barra da direita, onde o Claude fica.
  await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
}

// ---------------------------------------------------------------------------
// Continuar a última conversa do Claude
//
// O Claude guarda cada conversa em <config>/projects/<pasta>/<id>.jsonl, onde
// <pasta> é o caminho do projeto com tudo que não é letra ou número trocado
// por "-". A mais recente é a última conversa. Para reabrir, usamos o link
// oficial da extensão: <app>://anthropic.claude-code/open?session=<id>.
// ---------------------------------------------------------------------------
function claudeConfigDir() {
  const vars = vscode.workspace.getConfiguration('claudeCode').get('environmentVariables');
  const fromSetting = Array.isArray(vars)
    && vars.find((v) => v && v.name === 'CLAUDE_CONFIG_DIR' && path.isAbsolute(String(v.value || '')));
  if (fromSetting) return fromSetting.value;
  if (process.env.CLAUDE_CONFIG_DIR && path.isAbsolute(process.env.CLAUDE_CONFIG_DIR)) return process.env.CLAUDE_CONFIG_DIR;
  return path.join(os.homedir(), '.claude');
}

function projectSlug(folder) { return folder.replace(/[^a-zA-Z0-9]/g, '-'); }

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readHeadTail(file, size, chunk = 256 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(Math.min(chunk, size));
    const n = fs.readSync(fd, head, 0, head.length, 0);
    let text = head.toString('utf8', 0, n);
    if (size > chunk) {
      const tail = Buffer.alloc(Math.min(chunk, size - chunk));
      const m = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
      text += '\n' + tail.toString('utf8', 0, m);
    }
    return text;
  } catch (_) { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

function shorten(t, max = 70) {
  t = String(t || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// Lê o título da conversa (o mesmo que aparece no histórico do Claude) e se ela
// tem alguma mensagem de verdade. Olha só o começo e o fim do arquivo.
function sessionInfo(file, size) {
  const text = readHeadTail(file, size);
  let custom = '', ai = '', summary = '', firstUser = '', hasUser = false;
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    let j; try { j = JSON.parse(line); } catch (_) { continue; } // linha cortada no meio
    if (j.type === 'user') {
      hasUser = true;
      if (!firstUser && !j.isMeta && j.message) {
        const t = messageText(j.message.content).trim();
        if (t && !t.startsWith('<')) firstUser = t;
      }
    }
    // Mesma ordem do histórico do Claude: nome dado por você, título automático,
    // resumo, primeira mensagem.
    if (j.type === 'custom-title' && typeof j.customTitle === 'string' && j.customTitle.trim()) custom = j.customTitle;
    else if (j.type === 'ai-title' && typeof j.aiTitle === 'string' && j.aiTitle.trim()) ai = j.aiTitle;
    else if (j.type === 'summary' && typeof j.summary === 'string' && j.summary.trim()) summary = j.summary;
  }
  return { hasUser, title: shorten(custom || ai || summary || firstUser || 'Conversa sem título') };
}

// Conversas do Claude nesta pasta, da mais recente para a mais antiga.
function listSessions(folder, configDir = claudeConfigDir(), limit = 30) {
  const base = path.join(configDir, 'projects');
  const slug = projectSlug(folder).toLowerCase();
  let names = [];
  try { names = fs.readdirSync(base); } catch (_) { return []; }
  // Sem diferenciar maiúsculas (no Windows o "C:" pode vir como "c:"). Caminhos
  // muito longos ganham um sufixo no nome da pasta.
  const dirs = names.filter((n) => {
    const l = n.toLowerCase();
    return l === slug || (slug.length > 200 && l.startsWith(slug.slice(0, 200)));
  });
  const files = [];
  for (const d of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(base, d)); } catch (_) { continue; }
    for (const e of entries) {
      if (!e.endsWith('.jsonl') || !SESSION_ID.test(e.slice(0, -6))) continue;
      const file = path.join(base, d, e);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.size > 0) files.push({ file, id: e.slice(0, -6), mtimeMs: st.mtimeMs, size: st.size });
      } catch (_) { /* sumiu */ }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const info = sessionInfo(f.file, f.size);
    if (info.hasUser) out.push({ id: f.id, mtimeMs: f.mtimeMs, title: info.title });
  }
  return out;
}

// Devolve { id, mtimeMs, title } da conversa mais recente do projeto, ou null.
function findLastSession(folder, configDir = claudeConfigDir()) {
  return listSessions(folder, configDir, 1)[0] || null;
}


// Sem a pergunta "Permitir que uma extensão abra este URI?" toda vez.
async function trustClaudeLinks() {
  const ext = vscode.workspace.getConfiguration('extensions');
  const trusted = ext.get('confirmedUriHandlerExtensionIds') || [];
  if (!trusted.some((id) => String(id).toLowerCase() === CLAUDE_EXT)) {
    await ext.update('confirmedUriHandlerExtensionIds', [...trusted, CLAUDE_EXT], vscode.ConfigurationTarget.Global);
  }
}

// Abre uma conversa numa aba, pelo link oficial da extensão do Claude.
async function openSession(id) {
  await trustClaudeLinks();
  const uri = vscode.Uri.parse(`${vscode.env.uriScheme}://${CLAUDE_EXT}/open?session=${encodeURIComponent(id)}`);
  return vscode.env.openExternal(uri);
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Conversas lado a lado: escolhe até 4 conversas e abre uma em cada parte da tela
// ---------------------------------------------------------------------------
const SIDE_BY_SIDE_LAYOUTS = {
  1: { orientation: 0, groups: [{}] },
  2: { orientation: 0, groups: [{}, {}] },
  3: { orientation: 0, groups: [{}, {}, {}] },
  // 2x2: duas linhas, cada uma com duas colunas
  4: { orientation: 1, groups: [{ groups: [{}, {}] }, { groups: [{}, {}] }] },
};

function whenAgo(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `há ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'ontem' : `há ${d} dias`;
}

// ---------------------------------------------------------------------------
// Lista "Arraste para abrir": cada conversa pode ser arrastada para qualquer
// parte da tela (ou para a borda, criando uma divisão nova).
//
// A lista de sessões do próprio Claude não diz qual conversa foi arrastada, por
// isso o Upfly tem a sua. O item arrastado leva um endereço upfly-chat:/<id>/...
// O editor abre esse endereço na parte onde você soltou; o Upfly vê em qual
// coluna ele caiu, fecha esse arquivo e abre a conversa do Claude ali.
// ---------------------------------------------------------------------------
const CHAT_SCHEME = 'upfly-chat';
const CHAT_DRAG_MIME = 'application/vnd.code.tree.upfly.chats';

function chatUri(s) {
  const safe = s.title.replace(/[\\/:*?"<>|#%]+/g, ' ').trim() || 'Conversa';
  return vscode.Uri.from({ scheme: CHAT_SCHEME, path: `/${s.id}/${safe}` });
}

class ChatFileSystem {
  constructor() { this._ev = new vscode.EventEmitter(); this.onDidChangeFile = this._ev.event; }
  watch() { return new vscode.Disposable(() => {}); }
  stat() { return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 0, permissions: vscode.FilePermission.Readonly }; }
  readDirectory() { return []; }
  readFile() { return new Uint8Array(); }
  createDirectory() { throw vscode.FileSystemError.NoPermissions(); }
  writeFile() { throw vscode.FileSystemError.NoPermissions(); }
  delete() { throw vscode.FileSystemError.NoPermissions(); }
  rename() { throw vscode.FileSystemError.NoPermissions(); }
}

// Abre a conversa numa aba do Claude na coluna pedida. Se ela já estava
// aberta em outra parte, leva essa aba para lá.
async function openChatIn(id, viewColumn) {
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open',
      id, undefined, viewColumn, undefined, undefined, { programmatic: 'pin-to-panel' });
  } catch (_) {
    await openSession(id); // versão antiga do Claude
    return;
  }
  await sleep(300);
  const g = vscode.window.tabGroups.activeTabGroup;
  const t = g.activeTab;
  const isClaude = t && t.input instanceof vscode.TabInputWebview && /claude/i.test(t.input.viewType);
  if (isClaude && viewColumn && g.viewColumn !== viewColumn) {
    try { await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: viewColumn }); } catch (_) {}
  }
}

async function onChatTabsOpened(e) {
  for (const tab of e.opened) {
    const uri = tab.input && tab.input.uri;
    if (!uri || uri.scheme !== CHAT_SCHEME) continue;
    const id = uri.path.split('/')[1];
    const col = tab.group.viewColumn;
    try { await vscode.window.tabGroups.close(tab, true); } catch (_) {}
    if (SESSION_ID.test(id)) await openChatIn(id, col);
  }
}

class ChatsProvider {
  constructor() {
    this._ev = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._ev.event;
    this.dragMimeTypes = ['text/uri-list'];
    this.dropMimeTypes = [];
    this._timer = undefined;
  }
  refresh() { this._ev.fire(); }
  // As conversas mudam a cada mensagem: atualiza no máximo a cada 3 segundos.
  refreshSoon() { if (!this._timer) this._timer = setTimeout(() => { this._timer = undefined; this.refresh(); }, 3000); }
  getTreeItem(i) { return i; }
  getChildren() {
    if (!hasFolder() || vscode.workspace.workspaceFolders[0].uri.scheme !== 'file') return [];
    return listSessions(vscode.workspace.workspaceFolders[0].uri.fsPath, claudeConfigDir(), 50).map((s) => {
      const t = new vscode.TreeItem(s.title);
      t.id = s.id;
      t.description = whenAgo(s.mtimeMs);
      t.tooltip = `${s.title}\n\nArraste para uma parte da tela para abrir ali.\nClique para abrir na parte em que você está.`;
      t.iconPath = new vscode.ThemeIcon('comment-discussion');
      t.resourceUri = chatUri(s);
      t.command = { command: 'upfly.openChatHere', title: 'Abrir', arguments: [s.id] };
      t.contextValue = 'upflyChat';
      return t;
    });
  }
  handleDrag(items, dataTransfer) {
    dataTransfer.set('text/uri-list', new vscode.DataTransferItem(items.map((i) => i.resourceUri.toString()).join('\r\n')));
  }
}
let chats;

function watchChats(context) {
  if (!hasFolder() || vscode.workspace.workspaceFolders[0].uri.scheme !== 'file') return;
  const base = vscode.Uri.file(path.join(claudeConfigDir(), 'projects'));
  const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '**/*.jsonl'));
  w.onDidCreate(() => chats.refreshSoon());
  w.onDidChange(() => chats.refreshSoon());
  w.onDidDelete(() => chats.refreshSoon());
  context.subscriptions.push(w);
}

async function openSideBySide() {
  if (!claudeInstalled()) { await ensureClaude({ interactive: true }); return; }
  if (!hasFolder() || vscode.workspace.workspaceFolders[0].uri.scheme !== 'file') {
    vscode.window.showInformationMessage('Abra a pasta do projeto primeiro: as conversas do Claude ficam guardadas por projeto.');
    return;
  }
  const sessions = listSessions(vscode.workspace.workspaceFolders[0].uri.fsPath);
  const novas = { label: '$(add) Conversa nova', description: 'abre um chat vazio', id: null };
  const items = sessions.map((s, i) => ({ label: s.title, description: whenAgo(s.mtimeMs), id: s.id, picked: i < 4 }));
  const qp = vscode.window.createQuickPick();
  qp.title = 'Conversas lado a lado';
  qp.placeholder = 'Marque até 4 conversas e aperte Enter';
  qp.canSelectMany = true;
  qp.matchOnDescription = true;
  qp.items = [...items, novas];
  qp.selectedItems = items.length ? qp.items.filter((i) => i.picked) : [novas];
  const chosen = await new Promise((resolve) => {
    let done = false;
    qp.onDidChangeSelection((sel) => {
      if (sel.length > 4) qp.selectedItems = sel.slice(0, 4);
      qp.title = `Conversas lado a lado (${Math.min(sel.length, 4)} de 4)`;
    });
    qp.onDidAccept(() => { done = true; resolve(qp.selectedItems.slice(0, 4)); qp.hide(); });
    qp.onDidHide(() => { if (!done) resolve(null); qp.dispose(); });
    qp.show();
  });
  if (!chosen || !chosen.length) return;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Abrindo as conversas lado a lado...' },
    async () => {
      // Os chats vão para o meio da tela: esconde a barra da direita.
      // (Abas do Claude já abertas não são fechadas: podem estar trabalhando.)
      try { await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar'); } catch (_) {}
      await vscode.commands.executeCommand('vscode.setEditorLayout', SIDE_BY_SIDE_LAYOUTS[chosen.length]);
      // claude-vscode.editor.open(conversa, texto, coluna, grupo, telaCheia, opções):
      // abre a conversa numa aba nova na coluna pedida. ("pin-to-panel" = sempre
      // em aba, sem mudar onde o Claude abre por padrão.) O link ?session= não
      // serve aqui: ele reaproveita sempre a mesma aba.
      for (let i = 0; i < chosen.length; i++) {
        try {
          await vscode.commands.executeCommand('claude-vscode.editor.open',
            chosen[i].id || undefined, undefined, i + 1, undefined, undefined, { programmatic: 'pin-to-panel' });
        } catch (_) {
          if (chosen[i].id) await openSession(chosen[i].id); // versão antiga do Claude
        }
        await sleep(300);
      }
      await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    });
}

// Abre a última conversa do projeto. Devolve true se cuidou do chat.
async function resumeLastConversation() {
  if (!setting('retomarUltimaConversa', true) || !claudeInstalled() || !hasFolder()) return false;
  const folder = vscode.workspace.workspaceFolders[0].uri;
  if (folder.scheme !== 'file') return false;
  const last = findLastSession(folder.fsPath);
  if (!last) return false;
  // Conversa recente: o Claude já a devolve sozinho na barra lateral.
  if (Date.now() - last.mtimeMs < CLAUDE_SELF_RESTORE_MS) return false;

  // Abre onde o Claude costuma abrir (barra da direita, por padrão).
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open',
      last.id, undefined, undefined, undefined, undefined, { programmatic: 'honor-preferred-location' });
  } catch (_) {
    if (!await openSession(last.id)) return false; // versão antiga do Claude
  }
  return true;
}

// ---------------------------------------------------------------------------
// Abrir o último projeto quando o Upfly Code abre sem pasta
// ---------------------------------------------------------------------------
// Primeira janela desde que o app abriu? (Uma "Nova janela" continua vazia.)
// Todas as janelas de uma mesma abertura têm o mesmo processo principal.
async function isFirstWindowOfLaunch() {
  const appPid = process.ppid;
  const first = ctx.globalState.get('upfly.appPid') !== appPid;
  await ctx.globalState.update('upfly.appPid', appPid);
  return first;
}

async function openLastProject() {
  if (!setting('abrirUltimoProjeto', true)) return false;
  const [last] = await recentFolders();
  if (!last || !fs.existsSync(last.fsPath)) return false;
  try {
    await vscode.commands.executeCommand('vscode.openFolder', last, { forceReuseWindow: true });
    return true;
  } catch (_) { return false; }
}

// ---------------------------------------------------------------------------
// Ícones dos arquivos (Material Icon Theme)
// ---------------------------------------------------------------------------
async function ensureFileIcons() {
  if (ctx.globalState.get('upfly.iconsReady')) return; // se a pessoa tirar, não insiste
  if (!vscode.extensions.getExtension(ICONS_EXT)) {
    try { await vscode.commands.executeCommand('workbench.extensions.installExtension', ICONS_EXT); } catch (_) {
      return; // sem internet: tenta de novo na próxima abertura
    }
  }
  await ctx.globalState.update('upfly.iconsReady', true);
}

// ---------------------------------------------------------------------------
// Português
// ---------------------------------------------------------------------------
function argvPath() {
  // ~/.upfly-code/argv.json (dataFolderName do product.json)
  let dataFolder = '.upfly-code';
  try {
    const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, 'product.json'), 'utf8'));
    if (product.dataFolderName) dataFolder = product.dataFolderName;
  } catch (_) { /* usa o padrão */ }
  return path.join(os.homedir(), dataFolder, 'argv.json');
}

function setLocaleInArgv(locale) {
  const file = argvPath();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { text = '{\n}\n'; }
  if (/"locale"\s*:/.test(text)) {
    text = text.replace(/"locale"\s*:\s*"[^"]*"/, `"locale": "${locale}"`);
  } else {
    const i = text.lastIndexOf('}');
    const before = text.slice(0, i).replace(/\s*$/, '');
    const needsComma = /[}\]"\d\w]\s*$/.test(before) && !/{\s*$/.test(before);
    text = before + (needsComma ? ',' : '') + `\n\t"locale": "${locale}"\n` + text.slice(i);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function ensurePortuguese() {
  if (vscode.env.language.toLowerCase().startsWith('pt')) return;
  if (ctx.globalState.get('upfly.ptbrAsked')) return;
  await ctx.globalState.update('upfly.ptbrAsked', true);
  try {
    if (!vscode.extensions.getExtension(PTBR_EXT)) {
      await installExtension(PTBR_EXT, 'Instalando o português...');
    }
    setLocaleInArgv('pt-br');
    vscode.window.showInformationMessage(
      'Pronto! Feche e abra o Upfly Code para ver tudo em português.');
  } catch (_) { /* sem internet: tenta de novo na próxima abertura */
    await ctx.globalState.update('upfly.ptbrAsked', false);
  }
}

// ---------------------------------------------------------------------------
// Layout parecido com o Trae: arquivos à esquerda, Claude à direita,
// terminal embaixo.
// ---------------------------------------------------------------------------
async function arrangeLayout() {
  if (!hasFolder()) return;
  try { await vscode.commands.executeCommand('workbench.view.explorer'); } catch (_) {}
  if (claudeInstalled()) {
    let resumed = false;
    try { resumed = await resumeLastConversation(); } catch (_) {}
    if (!resumed) {
      try { await openClaude(); } catch (_) {}
    }
  }
  if (vscode.window.terminals.length === 0) {
    const t = vscode.window.createTerminal({ name: 'Terminal' });
    t.show(true);
  }
}

// ---------------------------------------------------------------------------
// Página inicial
// ---------------------------------------------------------------------------
async function recentFolders() {
  try {
    const r = await vscode.commands.executeCommand('_workbench.getRecentlyOpened');
    return (r && r.workspaces || [])
      .map((w) => w.folderUri || (w.workspace && w.workspace.configPath))
      .filter((u) => u && u.scheme === 'file')
      .slice(0, 6);
  } catch (_) { return []; }
}

async function showHome() {
  if (homePanel) { homePanel.reveal(vscode.ViewColumn.One); await renderHome(); return; }
  homePanel = vscode.window.createWebviewPanel('upfly.home', 'Início', vscode.ViewColumn.One, {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
  });
  homePanel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.png');
  homePanel.onDidDispose(() => { homePanel = undefined; });
  homePanel.webview.onDidReceiveMessage(async (m) => {
    switch (m && m.cmd) {
      case 'openFolder': return vscode.commands.executeCommand('upfly.openFolder');
      case 'openRecent': return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(m.uri));
      case 'claude': return openClaude();
      case 'terminal': return vscode.commands.executeCommand('upfly.newTerminal');
      case 'shortcuts': return vscode.commands.executeCommand('upfly.shortcuts');
      case 'update': return pendingUpdate ? runUpdate(pendingUpdate) : checkForUpdates({ manual: true });
      case 'newFile': return vscode.commands.executeCommand('workbench.action.files.newUntitledFile');
    }
  });
  await renderHome();
}

async function renderHome() {
  if (!homePanel) return;
  const w = homePanel.webview;
  const n = nonce();
  const logo = w.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'media', 'logo.png'));
  const recents = await recentFolders();
  const recentHtml = recents.length
    ? recents.map((u) => {
      const name = path.basename(u.fsPath) || u.fsPath;
      const dir = u.fsPath.replace(os.homedir(), '~');
      return `<button class="recent" data-uri="${esc(u.toString())}"><span class="rname">📁 ${esc(name)}</span><span class="rpath">${esc(dir)}</span></button>`;
    }).join('')
    : '<p class="muted">As pastas que você abrir vão aparecer aqui.</p>';
  const claudeState = claudeInstalled()
    ? '<span class="ok">● pronto</span>'
    : '<span class="warn">● será instalado ao clicar</span>';
  const upd = pendingUpdate
    ? `<button class="banner" data-cmd="update">⬆ Nova versão ${esc(pendingUpdate.version)} disponível. Clique para atualizar.</button>`
    : '';

  w.html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource}; style-src 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); color: #DCE6F5; background: #0C1222; margin: 0; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 40px 32px 60px; }
  header { display: flex; align-items: center; gap: 18px; margin-bottom: 8px; }
  header img { height: 56px; }
  h1 { font-size: 28px; margin: 0; color: #fff; font-weight: 600; }
  .sub { color: #8FA3C4; font-size: 15px; margin: 4px 0 28px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
  .card { text-align: left; background: #111829; border: 1px solid #26324F; border-radius: 12px; padding: 18px 18px 16px;
          color: #DCE6F5; cursor: pointer; font: inherit; transition: border-color .15s, background .15s; }
  .card:hover, .card:focus { border-color: #0080FF; background: #141E36; outline: none; }
  .card.primary { background: linear-gradient(135deg, #0066D6, #0080FF); border-color: #1A90FF; color: #fff; }
  .card.primary:hover { background: linear-gradient(135deg, #0A72E6, #1A90FF); }
  .ic { font-size: 26px; display: block; margin-bottom: 10px; }
  .t { font-size: 17px; font-weight: 600; display: block; }
  .d { font-size: 13px; opacity: .8; display: block; margin-top: 4px; line-height: 1.4; }
  .k { display: inline-block; margin-top: 10px; font-size: 12px; padding: 2px 8px; border-radius: 6px; background: #0A0F1C66; border: 1px solid #ffffff22; }
  h2 { font-size: 15px; color: #8FA3C4; font-weight: 600; margin: 34px 0 12px; text-transform: uppercase; letter-spacing: .06em; }
  .recents { display: flex; flex-direction: column; gap: 6px; }
  .recent { display: flex; justify-content: space-between; gap: 16px; background: transparent; border: 1px solid transparent; border-radius: 8px;
            padding: 10px 12px; color: #DCE6F5; cursor: pointer; font: inherit; text-align: left; }
  .recent:hover, .recent:focus { background: #141C30; border-color: #26324F; outline: none; }
  .rname { font-weight: 600; } .rpath { color: #6B7894; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted { color: #6B7894; }
  .ok { color: #3DDC97; font-size: 12px; } .warn { color: #FFC857; font-size: 12px; }
  .banner { width: 100%; margin-bottom: 22px; padding: 14px 16px; border-radius: 10px; border: none; cursor: pointer; font: inherit;
            font-weight: 600; font-size: 15px; background: #FFC857; color: #0A0F1C; text-align: left; }
  .tips { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 24px; font-size: 14px; color: #C9D6EA; }
  .tips kbd { background: #1B2540; border: 1px solid #2A3758; border-radius: 5px; padding: 1px 7px; font-family: inherit; font-size: 12px; color: #fff; }
  a.more { color: #4DB2FF; cursor: pointer; text-decoration: none; font-size: 14px; display: inline-block; margin-top: 12px; }
</style></head><body><div class="wrap">
  ${upd}
  <header><img src="${logo}" alt=""><div><h1>Olá! O que vamos fazer hoje?</h1></div></header>
  <p class="sub">Abra a pasta do seu projeto e converse com o Claude ao lado. Ele lê, cria e corrige arquivos para você.</p>
  <div class="grid">
    <button class="card primary" data-cmd="openFolder"><span class="ic">📂</span><span class="t">Abrir uma pasta</span>
      <span class="d">Escolha a pasta do projeto. Os arquivos aparecem à esquerda.</span><span class="k">${MOD}+O</span></button>
    <button class="card" data-cmd="claude"><span class="ic">✨</span><span class="t">Conversar com o Claude ${claudeState}</span>
      <span class="d">Peça o que precisa em português. Na primeira vez ele pede para entrar com sua conta Claude e pergunta, em inglês, se você confia na pasta: clique em <b>Trust folder</b> se ela for sua.</span><span class="k">${MOD}+Shift+A</span></button>
    <button class="card" data-cmd="terminal"><span class="ic">⌨️</span><span class="t">Abrir o terminal</span>
      <span class="d">Para quem quer digitar comandos. Fica embaixo da tela.</span><span class="k">Ctrl+'</span></button>
  </div>
  <h2>Pastas recentes</h2>
  <div class="recents">${recentHtml}</div>
  <h2>Atalhos que mais ajudam</h2>
  <div class="tips">
    <div><kbd>${MOD}+P</kbd> procurar um arquivo pelo nome</div>
    <div><kbd>${MOD}+Shift+A</kbd> abrir o chat do Claude</div>
    <div><kbd>F1</kbd> procurar qualquer comando</div>
    <div><kbd>${MOD}+S</kbd> salvar (já salva sozinho)</div>
    <div><kbd>${MOD}+Shift+F</kbd> procurar texto em tudo</div>
    <div><kbd>${MOD}+B</kbd> mostrar ou esconder os arquivos</div>
  </div>
  <a class="more" data-cmd="shortcuts">Ver todos os atalhos →</a>
</div>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  document.querySelectorAll('[data-cmd]').forEach((el) => el.addEventListener('click', () => vscode.postMessage({ cmd: el.dataset.cmd })));
  document.querySelectorAll('.recent').forEach((el) => el.addEventListener('click', () => vscode.postMessage({ cmd: 'openRecent', uri: el.dataset.uri })));
</script></body></html>`;
}

// ---------------------------------------------------------------------------
// Atalhos
// ---------------------------------------------------------------------------
function showShortcuts() {
  const panel = vscode.window.createWebviewPanel('upfly.shortcuts', 'Atalhos', vscode.ViewColumn.Active, {});
  const rows = [
    ['Arquivos', [
      [`${MOD}+O`, 'Abrir uma pasta'],
      [`${MOD}+P`, 'Procurar um arquivo pelo nome'],
      [`${MOD}+N`, 'Novo arquivo'],
      [`${MOD}+S`, 'Salvar (o Upfly Code também salva sozinho)'],
      [`${MOD}+B`, 'Mostrar ou esconder a lista de arquivos'],
      [`${MOD}+Shift+F`, 'Procurar um texto em todos os arquivos'],
      [`${MOD}+W`, 'Fechar a aba atual'],
    ]],
    ['Claude', [
      [`${MOD}+Shift+A`, 'Abrir o chat do Claude'],
      [`${MOD}+Esc`, 'Alternar entre o arquivo e o chat'],
      [`${isMac ? 'Option' : 'Alt'}+K`, 'Mandar o trecho selecionado para o Claude'],
      [`${MOD}+Shift+Esc`, 'Nova conversa em uma aba'],
    ]],
    ['Terminal', [
      ['Ctrl+\'', 'Mostrar ou esconder o terminal'],
      ['Ctrl+Shift+\'', 'Novo terminal'],
      [`${MOD}+C / ${MOD}+V`, 'Copiar e colar (no terminal, com texto selecionado)'],
    ]],
    ['Geral', [
      ['F1', 'Procurar qualquer comando ou configuração'],
      [`${MOD}+Z`, 'Desfazer'],
      [`${MOD}+=` + ' / ' + `${MOD}+-`, 'Aumentar ou diminuir o tamanho de tudo'],
    ]],
  ];
  const body = rows.map(([title, list]) => `<h2>${esc(title)}</h2><table>${
    list.map(([k, d]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(d)}</td></tr>`).join('')}</table>`).join('');
  panel.webview.html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body { font-family: var(--vscode-font-family); background: #0C1222; color: #DCE6F5; padding: 28px 36px; max-width: 760px; }
  h1 { color: #fff; font-size: 24px; font-weight: 600; } h2 { color: #00D4FF; font-size: 15px; margin-top: 26px; }
  table { border-collapse: collapse; width: 100%; } td { padding: 7px 10px; border-bottom: 1px solid #1B2540; font-size: 14px; }
  td:first-child { width: 210px; }
  kbd { background: #1B2540; border: 1px solid #2A3758; border-radius: 5px; padding: 2px 8px; font-family: inherit; color: #fff; font-size: 13px; }
</style></head><body><h1>Atalhos do Upfly Code</h1>
<p>Não precisa decorar: aperte <kbd>F1</kbd> e escreva o que quer fazer, em português.</p>${body}</body></html>`;
}

// ---------------------------------------------------------------------------
// Painel "O que você quer fazer?" (ícone da Upfly na barra da esquerda)
// ---------------------------------------------------------------------------
class ActionsProvider {
  constructor() { this._ev = new vscode.EventEmitter(); this.onDidChangeTreeData = this._ev.event; }
  refresh() { this._ev.fire(); }
  getTreeItem(i) { return i; }
  getChildren() {
    const item = (label, cmd, icon, desc) => {
      const t = new vscode.TreeItem(label);
      t.command = { command: cmd, title: label };
      t.iconPath = new vscode.ThemeIcon(icon);
      if (desc) t.description = desc;
      return t;
    };
    const list = [
      item('Página inicial', 'upfly.home', 'home'),
      item('Abrir uma pasta', 'upfly.openFolder', 'folder-opened', `${MOD}+O`),
      item('Procurar arquivo pelo nome', 'upfly.findFile', 'search', `${MOD}+P`),
      item('Conversar com o Claude', 'upfly.openClaude', 'sparkle', `${MOD}+Shift+A`),
      item('Conversas lado a lado', 'upfly.sideBySide', 'layout'),
      item('Abrir terminal', 'upfly.newTerminal', 'terminal', 'Ctrl+\''),
      item('Ver atalhos', 'upfly.shortcuts', 'keyboard'),
    ];
    list.push(pendingUpdate
      ? item(`Atualizar para a versão ${pendingUpdate.version}`, 'upfly.checkUpdate', 'cloud-download', 'nova!')
      : item('Procurar atualização', 'upfly.checkUpdate', 'cloud-download', `versão ${currentVersion()}`));
    return list;
  }
}
let actions;

// ---------------------------------------------------------------------------
// Atualizações
// ---------------------------------------------------------------------------
function assetSuffix() {
  if (process.platform === 'win32') return '-windows.zip';
  if (process.platform === 'darwin') return process.arch === 'x64' ? '-macos-intel.zip' : '-macos.zip';
  return process.arch === 'arm64' ? '-linux-arm64.tar.gz' : '-linux.tar.gz';
}

async function fetchLatest() {
  const repo = pkg.upfly && pkg.upfly.updateRepo;
  if (!repo) return null;
  // UPFLY_UPDATE_API só é usado nos testes automáticos.
  const api = process.env.UPFLY_UPDATE_API || 'https://api.github.com';
  const data = await getJson(`${api}/repos/${repo}/releases/latest`);
  if (!data || !data.tag_name) return null;
  const suffix = assetSuffix();
  const asset = (data.assets || []).find((a) => a.name === 'UpflyCode' + suffix)
    || (data.assets || []).find((a) => a.name.endsWith(suffix));
  return {
    version: data.tag_name.replace(/^v/, ''),
    notesUrl: data.html_url,
    url: asset && asset.browser_download_url,
  };
}

function setUpdateBadge() {
  if (pendingUpdate) {
    statusUpdate.text = `$(cloud-download) Atualizar para ${pendingUpdate.version}`;
    statusUpdate.tooltip = 'Há uma versão nova do Upfly Code. Clique para atualizar.';
    statusUpdate.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    statusUpdate.show();
  } else {
    statusUpdate.hide();
  }
  if (actions) actions.refresh();
  if (homePanel) renderHome();
}

async function checkForUpdates({ manual } = {}) {
  lastUpdateCheck = Date.now();
  let info;
  try { info = await fetchLatest(); } catch (e) {
    if (manual) vscode.window.showWarningMessage('Não foi possível procurar atualizações agora. Confira sua internet.');
    return;
  }
  if (info && info.url && isNewer(info.version, currentVersion())) {
    pendingUpdate = info;
    setUpdateBadge();
    const alreadyAsked = ctx.globalState.get('upfly.updateAsked') === info.version;
    if (manual || !alreadyAsked) {
      await ctx.globalState.update('upfly.updateAsked', info.version);
      askToUpdate(info);
    }
  } else {
    pendingUpdate = null;
    setUpdateBadge();
    if (manual) vscode.window.showInformationMessage(`Você já está na versão mais recente (${currentVersion()}).`);
  }
}

async function askToUpdate(info) {
  const now = { title: 'Atualizar agora' };
  const notes = { title: 'O que mudou' };
  const later = { title: 'Depois', isCloseAffordance: true };
  // Janela no meio da tela: ninguém deixa passar. "Depois" deixa o aviso
  // amarelo na barra de baixo, para atualizar quando quiser.
  const pick = await vscode.window.showInformationMessage(
    `Há uma versão nova do Upfly Code: ${info.version}`,
    {
      modal: true,
      detail: `Você está usando a versão ${currentVersion()}. A atualização leva menos de um minuto: `
        + 'o Upfly Code fecha, se atualiza e abre de novo sozinho. Seus arquivos e conversas continuam onde estão.',
    },
    now, notes, later);
  if (pick === now) runUpdate(info);
  else if (pick === notes) vscode.env.openExternal(vscode.Uri.parse(info.notesUrl));
  // "Depois": o aviso amarelo continua na barra de baixo.
}

function runUpdate(info) {
  const bin = path.join(ctx.extensionPath, 'bin');
  const appRoot = vscode.env.appRoot; // .../resources/app
  let shellPath, shellArgs;
  if (process.platform === 'win32') {
    shellPath = 'powershell.exe';
    shellArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bin, 'self-update.ps1'),
      '-Url', info.url, '-Version', info.version, '-AppRoot', appRoot];
  } else {
    shellPath = '/bin/bash';
    shellArgs = [path.join(bin, 'self-update.sh'), info.url, info.version, appRoot];
  }
  const term = vscode.window.createTerminal({ name: 'Atualização do Upfly Code', shellPath, shellArgs });
  term.show();
  const sub = vscode.window.onDidCloseTerminal(async (t) => {
    if (t !== term) return;
    sub.dispose();
    if (t.exitStatus && t.exitStatus.code === 0) {
      // O script deixou a troca preparada: ela acontece quando o app fecha,
      // e o app abre sozinho de novo.
      await vscode.commands.executeCommand('workbench.action.quit');
    }
  });
}

function scheduleUpdates() {
  setTimeout(() => checkForUpdates().catch(() => {}), Number(process.env.UPFLY_UPDATE_DELAY_MS) || 8000);
  const timer = setInterval(() => checkForUpdates().catch(() => {}), UPDATE_EVERY_MS);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
  // Voltou para a janela depois de muito tempo? Confere de novo.
  ctx.subscriptions.push(vscode.window.onDidChangeWindowState((s) => {
    if (s.focused && Date.now() - lastUpdateCheck > UPDATE_EVERY_MS) checkForUpdates().catch(() => {});
  }));
}

// ---------------------------------------------------------------------------
async function activate(context) {
  ctx = context;
  pkg = context.extension.packageJSON;

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('upfly.home', showHome);
  reg('upfly.openFolder', () => vscode.commands.executeCommand('workbench.action.files.openFolder'));
  reg('upfly.findFile', () => vscode.commands.executeCommand('workbench.action.quickOpen'));
  reg('upfly.openClaude', openClaude);
  reg('upfly.sideBySide', openSideBySide);
  reg('upfly.openChatHere', (id) => openChatIn(id, vscode.window.tabGroups.activeTabGroup.viewColumn));
  reg('upfly.refreshChats', () => chats.refresh());
  chats = new ChatsProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(CHAT_SCHEME, new ChatFileSystem(), { isReadonly: true }),
    vscode.window.createTreeView('upfly.chats', { treeDataProvider: chats, dragAndDropController: chats, canSelectMany: true }),
    // A mesma lista também no painel do Upfly (se o Claude esconder o painel de sessões dele).
    vscode.window.createTreeView('upfly.chatsUpfly', { treeDataProvider: chats, dragAndDropController: chats, canSelectMany: true }),
    vscode.window.tabGroups.onDidChangeTabs((e) => { onChatTabsOpened(e).catch(() => {}); }),
  );
  watchChats(context);
  reg('upfly.setupClaude', () => ensureClaude({ interactive: true }));
  reg('upfly.newTerminal', () => { const t = vscode.window.createTerminal({ name: 'Terminal' }); t.show(); });
  reg('upfly.shortcuts', showShortcuts);
  reg('upfly.checkUpdate', () => (pendingUpdate ? runUpdate(pendingUpdate) : checkForUpdates({ manual: true })));

  actions = new ActionsProvider();
  context.subscriptions.push(vscode.window.registerTreeDataProvider('upfly.actions', actions));

  const claudeBtn = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  claudeBtn.text = '$(sparkle) Claude';
  claudeBtn.tooltip = `Conversar com o Claude (${MOD}+Shift+A)`;
  claudeBtn.command = 'upfly.openClaude';
  claudeBtn.show();
  const sideBtn = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 999);
  sideBtn.text = '$(layout) Lado a lado';
  sideBtn.tooltip = 'Abrir várias conversas do Claude lado a lado';
  sideBtn.command = 'upfly.sideBySide';
  sideBtn.show();
  context.subscriptions.push(sideBtn);
  const homeBtn = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1001);
  homeBtn.text = '$(home) Início';
  homeBtn.tooltip = 'Página inicial do Upfly Code';
  homeBtn.command = 'upfly.home';
  homeBtn.show();
  statusUpdate = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
  statusUpdate.command = 'upfly.checkUpdate';
  context.subscriptions.push(claudeBtn, homeBtn, statusUpdate);

  const firstWindow = await isFirstWindowOfLaunch();
  if (!hasFolder() && firstWindow && await openLastProject()) {
    // A janela recarrega já com o último projeto.
    return;
  }

  if (!hasFolder()) {
    // Sem pasta aberta, o chat do Claude fica fechado: aberto na pasta pessoal
    // ele pergunta (em inglês) se você confia nela, toda vez.
    try { await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar'); } catch (_) {}
    await showHome();
  }

  // Primeiro uso: português e chat do Claude, sem a pessoa precisar procurar.
  ensurePortuguese().catch(() => {});
  ensureFileIcons().catch(() => {});
  arrangeLayout().catch(() => {});
  if (!claudeInstalled()) {
    ensureClaude().then((ok) => { if (ok && hasFolder()) openClaude(); }).catch(() => {});
  }
  context.subscriptions.push(vscode.extensions.onDidChange(() => { if (homePanel) renderHome(); }));

  scheduleUpdates();
}

function deactivate() {}

module.exports = { activate, deactivate, _test: { isNewer, setLocaleInArgv, projectSlug, findLastSession, listSessions } };
