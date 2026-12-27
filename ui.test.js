const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('scripts inline do painel sao JavaScript valido', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const scripTags = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  let count = 0;
  while ((match = scripTags.exec(html))) {
    count += 1;
    assert.doesNotThrow(() => new vm.Script(match[1]), `script inline #${count} contem erro de sintaxe`);
  }
  assert.ok(count > 0, 'nenhum script inline encontrado no index.html');
});

test('painel carrega a normalização central sem duplicar a regra', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const shared = fs.readFileSync(path.join(__dirname, 'phone-utils.js'), 'utf8');

  assert.match(html, /<script src="\/phone-utils\.js"><\/script>/);
  assert.doesNotMatch(html, /DDDS_VALIDOS\s*=\s*new Set/);
  assert.doesNotMatch(html, /replace\(\/\\D\/g/);
  assert.doesNotThrow(() => new vm.Script(shared), 'phone-utils.js contem erro de sintaxe');

  const context = {};
  vm.createContext(context);
  vm.runInContext(shared, context);
  assert.equal(context.PhoneUtils.extrairDDD('065999998888'), '65');
  assert.equal(
    context.PhoneUtils.chaveComparacaoTelefone('5565999998888@s.whatsapp.net'),
    '6599998888'
  );
});

test('painel não oferece ações locais de QR para servidor WhatsApp remoto', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

  assert.match(html, /const connectionControls=waState\.provider==="meta"\s*\?[\s\S]*?:\s*waState\.remote/);
  assert.match(html, /Status no servidor Baileys: <b>\$\{esc\(waState\.remoteStatus\|\|waState\.status\)\}/);
  assert.match(html, /waState\.remote\?"":status==="open"/);
  assert.match(html, /endpoint protegido <code>\/qr<\/code>/);
});

test('painel oferece bot NOC para transformar offline em rascunhos, sem envio automático', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

  assert.match(html, /function nocDraftView\(\)/);
  assert.match(html, /data-a="nocbot"/);
  assert.match(html, /btn\("s","editgroup"/);
  assert.match(html, /editgroup\(r\)\{/);
  assert.match(html, /if\(telefone\)fields\.responsavel_telefone=telefone/);
  assert.match(html, /data-a="gesend"/);
  assert.match(html, /gedelid\(id\)\{/);
  assert.match(html, /data-a="gedelgroup"/);
  assert.match(html, /method:"DELETE"/);
  assert.match(html, /ENVIAR WHATSAPP/);
  assert.match(html, /\/api\/bots\/noc\/run/);
  assert.match(html, /window\.addEventListener\("noc:offline"/);
  assert.match(html, /O bot somente prepara os rascunhos/);
  assert.match(html, /Nenhuma mensagem enviada/);
});

test('painel NOC integra baixa, agrupamento e dedupe com o aplicativo', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

  assert.match(html, /window\.addEventListener\("noc:baixa",async e=>/);
  assert.match(html, /const fields=\{status:"Resolvido",data_resolucao:detail\.dataResolucao/);
  assert.match(html, /observacoes:detail\.observacao\|\|"Baixa dada no Painel NOC"/);
  assert.match(html, /apiRequest\("\/api\/cameras\/bulk",\{method:"PUT"/);
  assert.match(html, /await loadFromApi\(\)/);

  assert.match(html, /nocPainelGrupos=Array\.isArray\(e\.detail\?\.groups\)\?e\.detail\.groups:\[\]/);
  assert.match(html, /if\(nocPainelGrupos\.length\)\{/);
  assert.match(html, /groups:nocPainelGrupos/);
  assert.match(html, /runNocBot\(\);/);
  assert.match(html, /Nenhuma mensagem enviada/);

  assert.match(html, /new CustomEvent\("noc:ids",\{detail:\{/);
  assert.match(html, /ids:cams\.map\(c=>c\.id\)/);
  assert.match(html, /responsaveis:\[\.\.\.new Map/);
});

test('prévia da mensagem não quebra antes de carregar as câmeras', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /esc\(g\[r\]\?\.\[0\]\?\.nome\|\|r\)/);
});

test('logo lateral exibe OFF ZERO com OFF em amarelo', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /<div class="logo" aria-label="OFF ZERO"><span class="off">OFF<\/span> ZERO<\/div>/);
  assert.match(html, /\.logo \.off\{color:#ffcc00\}/);
  assert.doesNotMatch(html, /<img src="logo-sentry\.png"/);
});

test('mensagem da aba Offline usa o modelo cobranca_padrao editado em Modelos', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /const OFFLINE_TEMPLATE_ID="cobranca_padrao"/);
  assert.match(html, /function findOfflineTemplate\(\)/);
  assert.match(html, /function renderOfflineTemplate\(corpo,nome,cameras\)/);
  assert.match(html, /const offlineTpl=findOfflineTemplate\(\)/);
  assert.match(html, /renderOfflineTemplate\(offlineTpl\.corpo,group\[0\]\.nome\|\|resp,cameras\)/);
  assert.match(html, /renderOfflineTemplate\(offlineTpl\.corpo,g\[r\]\?\.\[0\]\?\.nome\|\|r,l\)/);
  assert.match(html, /if\(tab==="templates"\|\|tab==="offline"\)draw\(\)/);
  assert.match(html, /if\(k==="offline"\)\{loadTemplates\(\)\}/);
  assert.match(html, /loadDiag\(\),loadTemplates\(\)/);
  assert.match(html, /Mensagem definida pelo modelo/);
  assert.match(html, /Este modelo é usado como mensagem pré-definida na aba/);
});

test('painel limita campos vindos da API para não travar a interface', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /const limitarTexto=/);
  assert.match(html, /camera_nome:limitarTexto\(c\.camera_nome\)/);
  assert.match(html, /observacoes:limitarTexto\(c\.observacoes,1000\)/);
  assert.match(html, /const visiveis=list\.slice\(0,150\)/);
  assert.match(html, /\+\$\{list\.length-visiveis\.length\} ID\(s\)/);
});

test('painel separa responsáveis com o mesmo nome por telefone', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /const respKeyFrom=/);
  assert.match(html, /nome repetido · usuário separado/);
  assert.match(html, /Nomes iguais com WhatsApp diferente viram usuários separados/);
  assert.match(html, /nomesPorGrupo/);
  assert.match(html, /Olá, \$\{group\[0\]\.nome\|\|resp\}/);
});

test('desenvolvedor define quais funções cada usuário vê no sistema', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /function allowedTabsFor\(user\)/);
  assert.match(html, /const canSeeTab=\(k,user=currentUser\)=>allowedTabsFor\(user\)\.includes\(k\)/);
  assert.match(html, /const visibleTabs=TABS\.filter\(t=>canSeeTab\(t\.k\)\)/);
  assert.match(html, /if\(!canSeeTab\(k\)\)\{toast\("Você não tem acesso a esta função"\)/);
  assert.match(html, /Funções visíveis no sistema/);
  assert.match(html, /data-perm-user="\$\{q\(item\.id\)\}"/);
  assert.match(html, /data-user-action="save-tabs"/);
  assert.match(html, /\/api\/auth\/users\/\$\{encodeURIComponent\(id\)\}\/permissions/);
  assert.match(html, /permissions_updated:"Funções atualizadas"/);
});

test('mensagem ao responsável oferece a quarta opção "Não sou responsável"', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /Aguardando o responsável escolher uma das quatro opções/);
  assert.match(html, /<span class="tag b">Já resolvi<\/span><span class="tag b">Não sou responsável<\/span>/);
  assert.match(html, /As quatro opções do alerta continuam válidas: Estou verificando, Preciso de suporte, Já resolvi e Não sou responsável\./);
});

test('aba SECURITY é exclusiva do desenvolvedor e monitora alertas em tempo real', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /\{k:"security",t:"SECURITY",d:"Monitoramento de segurança 24h/);
  assert.match(html, /const isDeveloper=\(\)=>Boolean\(currentUser&&currentUser\.role==="admin"&&\(currentUser\.isDeveloper\|\|String\(currentUser\.email\|\|""\)\.trim\(\)\.toLowerCase\(\)==="admin@multiweysentry\.com\.br"\)\)/);
  assert.match(html, /if\(dev\)return TAB_KEYS\.slice\(\);/);
  assert.match(html, /TAB_KEYS\.filter\(k=>k!=="security"&&\(k!=="users"\|\|admin\)/);
  assert.match(html, /TABS\.filter\(t=>t\.k!=="security"\)\.map\(t=>\{/);
  assert.match(html, /function securityView\(\)/);
  assert.match(html, /if\(tab==="security"\)return securityView\(\);/);
  assert.match(html, /function loadSecurity\(\)/);
  assert.match(html, /function runSecurityScan\(\)/);
  assert.match(html, /function ackSecurityAlert\(id\)/);
  assert.match(html, /function ackAllSecurityAlerts\(\)/);
  assert.match(html, /apiRequest\("\/api\/security\/status"\)/);
  assert.match(html, /apiRequest\("\/api\/security\/alerts\?limit=100"\)/);
  assert.match(html, /apiRequest\("\/api\/security\/scan",\{method:"POST"\}\)/);
  assert.match(html, /apiRequest\(`\/api\/security\/alerts\/\$\{encodeURIComponent\(id\)\}\/ack`,\{method:"POST"\}\)/);
  assert.match(html, /apiRequest\("\/api\/security\/alerts\/ack-all",\{method:"POST"\}\)/);
  assert.match(html, /waSocket\.on\("security:alert",/);
  assert.match(html, /data-sec-ack="\$\{q\(a\.id\)\}"/);
  assert.match(html, /data-sec-all="1"/);
  assert.match(html, /data-sec-scan="1"/);
  assert.match(html, /security:\"bi-shield-lock-fill\"/);
  assert.match(html, /setInterval\(\(\)=>\{if\(isDeveloper\(\)&&!authRequired&&!currentUser\?\.mustChangePassword\)loadSecurity\(\)\},15000\)/);
});

test('painel não afirma que mensagens sem WhatsApp configurado serão enfileiradas', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

  assert.match(html, /waState\.status==="unsupported"/);
  assert.match(html, /WhatsApp não configurado neste painel · mensagens não serão enviadas/);
  assert.doesNotMatch(html, /alertas ficarão na fila, sem envio/);
});
