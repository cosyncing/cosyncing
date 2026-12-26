declare const WORKSPACE_CATALOGS: Record<string, Record<string, string>>;
const catalogs = WORKSPACE_CATALOGS;
export const languages = { en: 'English', zh: '简体中文', ja: '日本語', ko: '한국어', es: 'Español' };
export let language = localStorage.getItem('cosy:language') || '';
const translations = new Map<string, string>();
let position: number;
function select(value: string) {
  const locale = (value || navigator.language).split('-')[0]!;
  const selected = catalogs[locale] ?? catalogs.en!;
  document.documentElement.lang = catalogs[locale] ? locale : 'en';
  for (const [id, english] of Object.entries(catalogs.en!)) translations.set(english, selected[id] || english);
  position = ['zh', 'ja', 'ko', 'es'].indexOf(locale);
  language = value;
}
select(language);
export function changeLanguage(value: string) {
  localStorage.setItem('cosy:language', value);
  select(value);
}
const extra: Record<string, string[]> = {
  'Command palette': ['命令面板', 'コマンドパレット', '명령 팔레트', 'Paleta de comandos'],
  'Commands': ['命令', 'コマンド', '명령', 'Comandos'],
  'Search conversations': ['搜索对话', '会話を検索', '대화 검색', 'Buscar conversaciones'],
  'Search messages': ['搜索消息', 'メッセージを検索', '메시지 검색', 'Buscar mensajes'],
  'Switch session': ['切换会话', 'セッションを切り替え', '세션 전환', 'Cambiar de sesión'],
  'Quick switch': ['快速切换', 'クイック切り替え', '빠른 전환', 'Cambio rápido'],
  'Save layout': ['保存布局', 'レイアウトを保存', '레이아웃 저장', 'Guardar diseño'],
  'Changes': ['更改', '変更', '변경 사항', 'Cambios'],
  'Next pending decision': ['下一个待处理请求', '次の確認待ちのリクエスト', '다음 대기 요청', 'Siguiente solicitud pendiente'],
  'Usage and quota': ['用量与配额', '使用量と上限', '사용량 및 할당량', 'Uso y cuota'],
  'Usage': ['用量', '使用量', '사용량', 'Uso'],
  'Diagnostics': ['诊断', '診断', '진단', 'Diagnóstico'],
  'Back to workspace': ['返回工作区', 'ワークスペースに戻る', '작업 공간으로 돌아가기', 'Volver al espacio de trabajo'],
  'Access token': ['访问令牌', 'アクセストークン', '액세스 토큰', 'Token de acceso'],
  'Working': ['进行中', '実行中', '진행 중', 'En curso'],
  'Recent sessions': ['最近会话', '最近のセッション', '최근 세션', 'Sesiones recientes'],
  'Waiting for you': ['等待你的回复', '返答待ち', '응답 대기', 'Esperando tu respuesta'],
  'All commands': ['所有命令', 'すべてのコマンド', '모든 명령', 'Todos los comandos'],
  'New': ['新建', '新規', '새로 만들기', 'Nuevo'],
};
export const t = (text: string) => extra[text]?.[position] ?? translations.get(text) ?? text;
