// Gofile のページの中（MAIN world）で、Gofile の FileManager と DOM を読む。
// Gofile の内部（FileManager の形・DOM の目印）を読むのはここだけにする。Gofile の仕様変更で壊れたら、まずここを直す
// （README の「Gofile への依存点」の表と、scripts/check-gofile.mjs の点検も一緒に直す）。
import { CONTENT_PATH_RE, FILE_HASH_RE, gofileUrl } from '@/utils/cnl';

// Gofile の FileManager。中の形は Gofile しだいなので any で持ち、読むのは下の gofile オブジェクトだけにする
let fm: any = null;
let recaptureTried = false;

// ---- FileManager の捕捉（gofile-enhanced と同じ手法）----
// FileManager のコンストラクタが `this.loadSeq = 0` を代入した瞬間に拾う。ページのスクリプトより先に仕掛ける必要があるので、
// document_start の content script（MAIN world）の最初に同期で呼ぶ。表示中のフォルダと選択状態を知るためだけに使う。
// 拡張機能の content script はページのスクリプトより先に動くが、捕まえ損ねた時は gofile.recapture() で作り直させて拾う
export function installCapture(): void {
  Object.defineProperty(Object.prototype, 'loadSeq', {
    set(this: any, val: unknown) {
      Object.defineProperty(this, 'loadSeq', { value: val, writable: true, configurable: true, enumerable: true });
      if (this?.state && this.root && 'selection' in this.state) fm = this;
    },
    get() {
      return undefined;
    },
    configurable: true,
  });
}

export const hasFileManager = (): boolean => !!fm;
export const recaptureWasTried = (): boolean => recaptureTried;

export interface BarState {
  ready: boolean;
  // Gofile の仕様変更が疑われる理由だけ。読み込み中・パスワード入力待ちなど正常に起こりうる「まだ置けない」時は null
  problem: string | null;
  fileView?: boolean;
  target?: Element;
}

// 一覧の 1 項目（Gofile の形）
export interface FmEntry {
  id?: string;
  type?: string;
  code?: string;
  [key: string]: unknown;
}

export const gofile = {
  // ツールバーを置けるかどうかと、置けない時の理由
  barState(): BarState {
    if (!fm) return { ready: false, problem: 'FileManager を捕捉できない' };
    const st = fm.state;
    if (!st || !('status' in st)) return { ready: false, problem: 'FileManager に state.status がない' };
    if (fm.destroyed || st.status !== 'ready' || !fm.root?.isConnected) return { ready: false, problem: null };
    const fileView = !!st.fileView;
    const selector = fileView ? '#fm-root' : '#fm-toolbar';
    const target = document.querySelector(selector);
    if (!target) return { ready: false, problem: `${selector} が見つからない` };
    return { ready: true, problem: null, fileView, target };
  },

  hasFileManagerRoot: (): boolean => !!document.querySelector('#fm-root'),

  // FileManager を捕まえ損ねていたら（ファイル管理部分はあるのに fm が無い）、Gofile のルーターに popstate を送って
  // 今のページを描き直させる。描き直しで FileManager が作り直され、コンストラクタの loadSeq の代入を拾える。
  // 一覧は Gofile のキャッシュから出るので、読み込み直しはしない。繰り返さないよう 1 回だけ。送ったら true
  recapture(): boolean {
    if (fm || recaptureTried || !gofile.hasFileManagerRoot()) return false;
    recaptureTried = true;
    console.log('[Gofile JD2 Manager]', 'FileManager を捕まえ損ねたので、Gofile に今のページを描き直させます');
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    return true;
  },

  isLoaded: (): boolean => !!fm?.state?.folder,
  isFileView: (): boolean => !!fm?.state?.fileView,
  selectionCount: (): number => fm?.state?.selection?.size ?? 0,

  // 表示中のフォルダ（サブフォルダのこともある）のコード。分からなければ null
  folderCode: (): string | null => fm?.state?.folder?.code ?? fm?.params?.contentId ?? null,

  // 表示中のフォルダの直下の項目
  children(): FmEntry[] {
    const folder = fm?.state?.folder;
    const c = folder?.children ?? folder?.contents ?? {};
    const list = Array.isArray(c) ? c : Object.values(c);
    return list.length ? list : (fm?.state?.items ?? []);
  },

  selectedEntries(): FmEntry[] {
    const ids = new Set(fm?.state?.selection || []);
    return gofile.children().filter((c) => ids.has(c.id));
  },

  // 一覧の項目を JD2 に渡す URL にする。分からなければ null
  //   フォルダ: https://gofile.io/d/<コード>
  //   ファイル: https://gofile.io/d/<表示中のフォルダ>#file=<ID>（JD2 の Gofile プラグインの形式）
  entryUrl(entry: FmEntry, folderCode: string | null): string | null {
    if (entry.type === 'folder') return entry.code ? gofileUrl(entry.code) : null;
    return folderCode && entry.id ? `${gofileUrl(folderCode)}#file=${entry.id}` : null;
  },

  // パスワード入力フォーム（form[data-fm="password"]）を送った時に、Gofile がパスワードを覚える ID
  passwordFormIds: (): unknown[] => [fm?.params?.contentId, fm?.state?.gate?.contentId],

  // 表示中のフォルダ（またはファイル）のパスワードを探す ID
  folderIds(): unknown[] {
    const f = fm?.state?.folder;
    return [f?.code, f?.id, fm?.params?.contentId, fm?.state?.folderId];
  },

  // 表示中のフォルダにパスワードがかかっているか（一覧の項目と同じ password フラグ）
  isProtected: (): boolean => fm?.state?.folder?.password === true,

  // 単一ファイル表示のページの URL。ページの URL が /d/<コード> の形でなければ null。
  //   ハッシュに #file=<ID> があれば残し、それ以外のクエリ・ハッシュは落とす
  currentFileUrl(): string | null {
    const code = location.pathname.match(CONTENT_PATH_RE)?.[1];
    if (!code) return null;
    return gofileUrl(code) + (location.hash.match(FILE_HASH_RE)?.[0] ?? '');
  },

  // 自己診断で見る FileManager の中身（無ければ null）
  rawState: (): any => fm?.state ?? null,
};
