import type { ErrorResponse, TranslateResponse } from "@ccmsg/protocol";
import { withoutAttachmentLinks } from "./attachment-path.ts";
import { setBounded } from "./bounded-map.ts";

// TL 本文 (thinking / assistant 応答) の原文 → 日本語訳を提供する薄いレイヤ。
// Chrome built-in Translator API (https://developer.chrome.com/docs/ai/translator-api)
// をグローバル `Translator.create(...)` 経由で使用する。バンドルした翻訳ライブラリではなく
// ブラウザ内蔵モデルを使用するため、非対応ブラウザ / OS では `hasTranslatorApi()` が false を
// 返し、訳タブ (components/timeline/translation.ts の translationTabItems) 自体を表示しない。
//
// Design rationale: 段落 (`\n\n`) 単位で分割し、既に日本語主体の段落は翻訳をスキップする
// (Translator API に日本語を渡すと崩れることがあるため)。失敗した段落は原文へ
// fallback し、一部失敗で全体が壊れないようにする。

/** Chrome の Translator API はまだ TypeScript の lib.dom.d.ts に型定義が
 * 無い実験的グローバルなので、必要な形だけここで宣言する。 */
interface TranslatorLike {
  translate(text: string): Promise<string>;
}
interface TranslatorStatic {
  create(opts: { sourceLanguage: string; targetLanguage: string }): Promise<TranslatorLike>;
}
declare global {
  /** 対応ブラウザだけにある (無い環境では undefined)。 */
  var Translator: TranslatorStatic | undefined;
}

/** \p{Script=...} は Unicode script property escape — ES2018+ の RegExp `u`
 * フラグで使える。ひらがな/カタカナ/漢字を「日本語の文字」として数える。 */
const JAPANESE_CHAR_RE = /\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Han}/gu;
const LATIN_ALNUM_RE = /[A-Za-z0-9]/g;

/** 段落を「既に日本語」とみなす日本語文字比率のしきい値。
 *
 * 「日本語を 1 文字でも含めばスキップ」だと、英文 thinking に日本語の短い引用が
 * 混ざっただけで段落全体が翻訳対象から外れてしまう。日本語文字と英数文字の比率で
 * 判定し、0.1 以下なら日本語引用を含む英文として翻訳に回す。
 * 英文中心＋日本語一言の引用は実例で 0.06。逆側の日本語技術文は、英単語の方が
 * 1 語あたりの文字数が多くても、骨格の かな が効いて 0.1 を上回る (識別子 4 連の実例で 0.19)。
 * 識別子が極端に多い日本語 1 文は翻訳に回り得るが、その場合も原文タブは無傷で残る。 */
const JAPANESE_RATIO_THRESHOLD = 0.1;

export function shouldSkipParagraph(paragraph: string): boolean {
  if (paragraph.trim() === "") return true;
  const japanese = paragraph.match(JAPANESE_CHAR_RE)?.length ?? 0;
  if (japanese === 0) return false;
  const latin = paragraph.match(LATIN_ALNUM_RE)?.length ?? 0;
  // 日本語のみ (latin 0) は従来どおり skip。混在時は比率で判定。
  return japanese / (japanese + latin) > JAPANESE_RATIO_THRESHOLD;
}

/** 「英語の段落」とみなす日本語文字の比率の上限 (DR-0049 §8)。 */
const ENGLISH_PARAGRAPH_JAPANESE_RATIO = 0.2;
/** 判定に数える段落の下限の文字数 (DR-0049 §8)。「OK」「Done.」のような
 * 短い段落だけで本文全体を訳タブに倒さない。 */
const MIN_JUDGED_PARAGRAPH_CHARS = 20;

/** 行頭の fenced code の開き / 閉じ (``` か ~~~ を 3 つ以上)。 */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
/** インラインコード (同じ数のバッククォートで閉じる span)。 */
const INLINE_CODE_RE = /(`+)[^`]*?\1/g;
/** 空白を含まない token のうち、`/` を 2 つ以上含むもの (パス) と `://` を
 * 含むもの (URL)。backtick で囲まれていないパスや URL は英数字が多く、日本語の
 * 本文でも比率を英語側へ倒すので判定から外す。 */
const PATH_OR_URL_TOKEN_RE = /[^\s]*(?::\/\/|\/[^\s]*\/)[^\s]*/g;

/** fenced code block の行 (開き・閉じの行を含む) を空行に置き換える。閉じの
 * 無い fence は本文の終わりまでをコードとみなす (markdown の解釈と同じ)。 */
function withoutFencedCode(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const marker = FENCE_RE.exec(line)?.[1];
      if (fence === null) {
        if (marker === undefined) return line;
        fence = marker;
        return "";
      }
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      return "";
    })
    .join("\n");
}

/** 本文に英語の段落が 1 つでもあるか (DR-0049 §8: 既定のタブを ja(plamo)
 * にするか)。
 *
 * コード (fenced / インライン)・添付のリンク・パスと URL の token を除いた
 * 本文を空行で段落に分け、20 文字以上ある段落のうち、日本語文字 (ひらがな / カタカナ / 漢字) の比率が 2 割未満の
 * ものが 1 つでもあれば true。文字数と比率の分母は「日本語文字 + 英数字」で、
 * 記号・空白は数えない (shouldSkipParagraph と同じ数え方)。 */
export function hasEnglishParagraph(text: string): boolean {
  return withoutFencedCode(text)
    .split("\n\n")
    .some((paragraph) => {
      const prose = withoutAttachmentLinks(paragraph.replace(INLINE_CODE_RE, "")).replace(
        PATH_OR_URL_TOKEN_RE,
        "",
      );
      const japanese = prose.match(JAPANESE_CHAR_RE)?.length ?? 0;
      const latin = prose.match(LATIN_ALNUM_RE)?.length ?? 0;
      const count = japanese + latin;
      return (
        count >= MIN_JUDGED_PARAGRAPH_CHARS && japanese / count < ENGLISH_PARAGRAPH_JAPANESE_RATIO
      );
    });
}

function getTranslatorStatic(): TranslatorStatic | null {
  // 実ブラウザではコンストラクタ (function)、テストの mock では単なる
  // {create: ...} オブジェクトを差し込むことがあるが、どちらも create を持つ。
  return globalThis.Translator ?? null;
}

/** feature-detect: Chrome built-in Translator API がこの環境に存在するか。
 * components/timeline/Timeline.tsx がこれを読み、false なら translation.ts の
 * translationTabItems がタブ自体を出さない。 */
export function hasTranslatorApi(): boolean {
  return getTranslatorStatic() !== null;
}

let translatorPromise: Promise<TranslatorLike> | null = null;

/** en->ja の Translator インスタンスを遅延生成し、以降の呼び出しで使い回す
 * (create() 自体がモデルロード等でコストを持つ想定のため)。 */
function getTranslator(): Promise<TranslatorLike> {
  if (!translatorPromise) {
    const Translator = getTranslatorStatic();
    if (!Translator) {
      return Promise.reject(new Error("Translator API not available"));
    }
    // A rejected promise is still a truthy `Promise` object, so without the
    // `.catch` reset below a transient create() failure (language-pack
    // download in progress, missing user-gesture, ...) would permanently
    // wedge translatorPromise on that rejection — every later paragraph
    // (any thinking block, not just this one) would hit the same cached
    // rejection forever, with no way to retry short of a page reload
    // (adversarial review finding). Resetting to null on failure lets the
    // next call attempt create() again.
    translatorPromise = Translator.create({ sourceLanguage: "en", targetLanguage: "ja" }).catch(
      (e) => {
        translatorPromise = null;
        throw e;
      },
    );
  }
  return translatorPromise;
}

/** 段落 (原文) → 訳文のメモリキャッシュ。タブ切替や fold 開閉で同じ thinking ブロックを
 * 再訪しても毎回 API を叩き直さないよう段落単位で保持する。 */
const paragraphCache = new Map<string, string>();

/** 段落キャッシュ (browser / host 共通) の保持上限。キーは段落の原文そのもの
 * なので、開いた thinking ブロックの総量がそのまま常駐ヒープになる。再訪で
 * 効かせたいのは「今見ている周辺の thinking」であって全履歴ではないため、
 * 直近書き込み順で古い段落から捨てる。溢れた段落は次に開いた時に再翻訳
 * (host 経路なら daemon へ 1 op) されるだけで、表示は壊れない。 */
const PARAGRAPH_CACHE_MAX_ENTRIES = 512;

/** 1 段落を翻訳する。既に日本語主体の段落・空段落・API 失敗時は原文のまま返す。 */
async function translateParagraph(paragraph: string): Promise<string> {
  if (shouldSkipParagraph(paragraph)) return paragraph;
  const cached = paragraphCache.get(paragraph);
  if (cached !== undefined) return cached;
  try {
    const translator = await getTranslator();
    const result = await translator.translate(paragraph);
    setBounded(paragraphCache, paragraph, result, PARAGRAPH_CACHE_MAX_ENTRIES);
    registerParagraphTranslation(paragraph, result);
    return result;
  } catch {
    return paragraph;
  }
}

/** 訳の到着ごとに「その時点の本文」を受け取るコールバック。渡された文字列は
 * 訳が届いた段落だけ訳文・残りは原文のまま結合したもので、そのまま描画できる
 * (段落境界は原文と同じなので markdown 構造も崩れない)。 */
export type PartialTextListener = (partialText: string) => void;

/** 段落ごとの Promise を resolve した順に `results` へ反映しながら待つ。
 *
 * Design rationale: `Promise.all` の結果のみを返すと、1 テキスト内の全段落が
 * 揃うまで表示が原文のまま固まる (15 段落 thinking で数分)。段落は互いに
 * 独立して翻訳できるため、到達したものから順に `onPartial` へ流して部分的に訳文へ
 * 差し替えられるようにする。翻訳不要な段落と失敗段落は原文が入った初期値の
 * ままであるため、初期状態から「確定した原文」として扱われる。最終戻り値は
 * 全段落結合後の完成訳文。 */
export async function joinProgressively(
  paragraphs: string[],
  translateOne: (paragraph: string) => Promise<string>,
  onPartial?: PartialTextListener,
): Promise<string> {
  const results = [...paragraphs];
  await Promise.all(
    paragraphs.map(async (paragraph, index) => {
      const translated = await translateOne(paragraph);
      if (translated === results[index]) return;
      results[index] = translated;
      // 訳が原文と同じ段落 (skip / fallback) では results が動かないので
      // 通知も出ない — 表示が変わらない更新で再描画を積まない。
      onPartial?.(results.join("\n\n"));
    }),
  );
  return results.join("\n\n");
}

/** TL 本文 (thinking / assistant 応答) を日本語へ翻訳する。`\n\n` 単位で段落分割して
 * 翻訳・再結合することで markdown 構造 (箇条書き等) を崩さない。
 * `onPartial` を渡すと、段落の訳が届くたびに途中経過を受け取る。 */
export async function translateTextInBrowser(
  text: string,
  onPartial?: PartialTextListener,
): Promise<string> {
  return joinProgressively(text.split("\n\n"), translateParagraph, onPartial);
}

// --- 段落訳のレジストリ (TL 検索が原文/訳文の双方を見るための共有面) ---
//
// thinking の描画は訳文に差し替わるのに対し、検索 unit の text は原文なので、
// 「訳文の綴りで打ったクエリが数に入らない」「原文クエリで数に入るが画面上の
// 訳文には装飾が付かない」というずれが出る。訳文はここに段落単位で溜まり、
// Timeline が unit の検索テキストへ原文と並べて足す。段落単位なのは翻訳経路
// (browser/host) が段落単位でキャッシュしているのと同じ理由 — 同じ段落は
// thinking をまたいで共有できる。
const paragraphTranslations = new Map<string, string>();
let translationRevision = 0;
const translationListeners = new Set<() => void>();

/** 訳のレジストリを読む口。`revision` は登録済みの訳が増えるたびに進み、object
 * 自体もそのたびに差し替わる。これを useSyncExternalStore の snapshot にすると
 * 「訳が増えた」が identity の変化として届き、これを読む計算 (useMemo) の deps
 * にそのまま書ける。 */
export interface TranslationLookup {
  readonly revision: number;
  translatedTextOf(text: string): string | null;
}

let translationLookup: TranslationLookup = { revision: translationRevision, translatedTextOf };

export function registerParagraphTranslation(original: string, translated: string): void {
  // 訳が原文と同一の段落 (skip 判定を通ったもの、翻訳失敗の fallback) は
  // 何も足さないので登録しない。
  if (translated === original) return;
  if (paragraphTranslations.get(original) === translated) return;
  setBounded(paragraphTranslations, original, translated, PARAGRAPH_CACHE_MAX_ENTRIES);
  translationRevision++;
  translationLookup = { revision: translationRevision, translatedTextOf };
  for (const listener of translationListeners) listener();
}

/** 訳の到着を購読する (返り値で unsubscribe)。useSyncExternalStore 用。 */
export function subscribeTranslationRegistry(listener: () => void): () => void {
  translationListeners.add(listener);
  return () => {
    translationListeners.delete(listener);
  };
}

/** 現在の {@link TranslationLookup} (useSyncExternalStore の snapshot)。 */
export function getTranslationLookup(): TranslationLookup {
  return translationLookup;
}

/** 既に得られている訳で `text` (原文) を組み立てる。1 段落も訳が無ければ null。
 * 一部の段落だけ訳が届いている途中でも、その分を反映した文字列を返す。 */
export function translatedTextOf(text: string): string | null {
  let hit = false;
  const mapped = text.split("\n\n").map((paragraph) => {
    const translated = paragraphTranslations.get(paragraph);
    if (translated === undefined) return paragraph;
    hit = true;
    return translated;
  });
  return hit ? mapped.join("\n\n") : null;
}

export type HostTranslateRequest = (texts: string[]) => Promise<TranslateResponse | ErrorResponse>;

/** host 翻訳も browser 翻訳と同じ段落単位で成功結果を共有する。同じ段落は
 * thinking text をまたいで再利用し、失敗時は削除して helper 復帰後の再試行を
 * 許す。Promise を保持するため、同じ段落の並行要求も 1 op に集約される。
 *
 * paragraphCache と同じ上限を持つ。未解決の Promise が溢れて捨てられても、
 * onResult 側は「自分が入れた promise がまだ載っているか」を確認してから
 * 消すので他人のエントリを壊さない。捨てられた直後に同じ段落が再要求されれば
 * daemon への op が 1 回余分に出るだけで、結果は同じ。 */
const hostTextCache = new Map<string, Promise<string>>();

// 未完了の host 段落リクエスト数。daemon は helper を直列処理するため、
// 「翻訳中表示が固まっているのか妥当な待ちか」の判断材料として待ちキュー長の近似を UI に露出する。
// キャッシュヒットは request しないため加算しない。
let pendingHostCount = 0;
const pendingListeners = new Set<() => void>();
function notifyPendingChange(): void {
  for (const listener of pendingListeners) listener();
}
export function getPendingHostTranslationCount(): number {
  return pendingHostCount;
}
/** pending counter の変化を購読する。返り値で unsubscribe。 */
export function subscribePendingHostTranslation(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

/** テキスト全体の翻訳対象段落が host cache に揃っているかを返す。可視範囲外でも
 * キャッシュ済み結果は daemon request を増やさず即表示できる。 */
export function hasCachedHostText(text: string): boolean {
  return text
    .split("\n\n")
    .every((paragraph) => shouldSkipParagraph(paragraph) || hostTextCache.has(paragraph));
}

/** host で 1 段落を翻訳する。日本語主体の段落・空段落は daemon へ送らず、
 * request / daemon / helper のどの失敗もその段落の原文へ fallback する。
 *
 * Design rationale: daemon の translate op は `texts: string[]` を受け取れるが、常に 1 段落 1 op で送る。
 * helper は直列処理のため複数段落を束ねると末尾の長文が終わるまで 1 段落も表示できない。
 * 段落ごとに独立 op を投げることで、総時間が多少増えても訳を段階的に表示できる。 */
function translateParagraphOnHost(
  paragraph: string,
  request: HostTranslateRequest,
): Promise<string> {
  if (shouldSkipParagraph(paragraph)) {
    return Promise.resolve(paragraph);
  }
  const cached = hostTextCache.get(paragraph);
  if (cached) return cached;

  pendingHostCount++;
  notifyPendingChange();

  const settle = (text: string, ok: boolean): string => {
    if (!ok && hostTextCache.get(paragraph) === promise) {
      // 成功結果ではないためキャッシュを外し、後続 op で再試行できるようにする
      // (browser 経路 paragraphCache とは対照的に、host 経路は helper の一時的
      // 失敗からの復旧を想定してキャッシュに fallback を残さない)。
      hostTextCache.delete(paragraph);
    }
    pendingHostCount--;
    notifyPendingChange();
    return text;
  };

  const send = async (): Promise<string> => {
    let response: Awaited<ReturnType<HostTranslateRequest>>;
    try {
      // request 呼び出しを 1 microtask 遅らせる: request が同期 throw しても
      // settle が下の `promise` 初期化より前に走らないようにするため。
      response = await Promise.resolve().then(() => request([paragraph]));
    } catch {
      return settle(paragraph, false);
    }
    if (!response.ok) return settle(paragraph, false);
    // TranslateResponse.results は入力順を保つ契約 (protocol/src/index.ts)。
    // 1 要素で送っているので結果も 1 要素。item error / 結果欠落 (helper 破損)
    // はどちらもこの段落の原文 fallback。
    const result = response.results[0];
    if (result?.ok) {
      registerParagraphTranslation(paragraph, result.text);
      return settle(result.text, true);
    }
    return settle(paragraph, false);
  };

  // hostTextCache には送信前に promise を載せる: 同じ段落の並行要求はこの promise を
  // 共有し、daemon への op は 1 回に収まる。
  const promise = send();
  setBounded(hostTextCache, paragraph, promise, PARAGRAPH_CACHE_MAX_ENTRIES);
  return promise;
}

/** テキストを `\n\n` で分割し、翻訳対象の各段落を段落ごとの独立した
 * translate op として送る。結果は入力順に `\n\n` で再結合する。
 * `onPartial` を渡すと、段落の訳が届くたびに途中経過を受け取る (helper は
 * 直列なので、長い thinking ほどこの小出しが効く)。 */
export async function translateTextOnHost(
  text: string,
  request: HostTranslateRequest,
  onPartial?: PartialTextListener,
): Promise<string> {
  return joinProgressively(
    text.split("\n\n"),
    (paragraph) => translateParagraphOnHost(paragraph, request),
    onPartial,
  );
}

/** テスト専用: browser/host 両経路のモジュール内キャッシュと pending 状態を
 * リセットする。 */
export function _resetTranslatorStateForTest(): void {
  translatorPromise = null;
  paragraphCache.clear();
  hostTextCache.clear();
  paragraphTranslations.clear();
  translationRevision = 0;
  translationLookup = { revision: translationRevision, translatedTextOf };
  translationListeners.clear();
  pendingHostCount = 0;
  pendingListeners.clear();
}
