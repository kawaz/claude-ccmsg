// The reading dictionary's lines and replacement (DR-0045 §6), as pure
// functions: which words are found where, how the file's lines read, and how
// the file lays over the shipped dictionary. Reading the file and speaking
// are the daemon's (packages/daemon/test/say.test.ts).
import { describe, expect, test } from "bun:test";
import {
  applySayDictionary,
  compileSayDictionary,
  readSayDictionaryLines,
  sayDictionaryEntries,
  sayDictionaryProblems,
  type SayDictionaryEntry,
  userSayDictionary,
} from "../src/index.ts";

function say(entries: readonly SayDictionaryEntry[], text: string): string {
  return applySayDictionary(compileSayDictionary(entries), text);
}

const DAEMON = { word: "daemon", reading: "デーモン" };

describe("applySayDictionary", () => {
  // 何を保証するか: 語の両側が英数字でない境界 (`[_\b]` 区切り) でのみマッチする。
  // アンダースコア・空白・日本語・文字列端は区切りとなり、語の一部 (daemonize / mydaemon /
  // daemon2) にはマッチしない。
  test("finds a word only where neither side is a letter or a digit", () => {
    expect(say([DAEMON], "daemon")).toBe("デーモン");
    expect(say([DAEMON], "the daemon runs")).toBe("the デーモン runs");
    expect(say([DAEMON], "_daemon_")).toBe("_デーモン_");
    expect(say([DAEMON], "の daemon で")).toBe("の デーモン で");
    expect(say([DAEMON], "のdaemonで")).toBe("のデーモンで");
    expect(say([DAEMON], "daemon-sidecar, daemon.")).toBe("デーモン-sidecar, デーモン.");
    expect(say([DAEMON], "daemonize")).toBe("daemonize");
    expect(say([DAEMON], "mydaemon")).toBe("mydaemon");
    expect(say([DAEMON], "daemon2 2daemon")).toBe("daemon2 2daemon");
  });

  // 何を保証するか: 大文字・小文字を区別せずマッチし、辞書の読みで置換する (ヒットした語の元の表記は残さない)。
  test("matches without regard to case", () => {
    expect(say([DAEMON], "DAEMON Daemon dAeMoN")).toBe("デーモン デーモン デーモン");
    expect(say([{ word: "1Password", reading: "ワンパスワード" }], "1PASSWORD の")).toBe(
      "ワンパスワード の",
    );
  });

  // 何を保証するか: 同じ位置に複数の語がマッチする場合は最長一致 (辞書の並び順によらない)。
  test("takes the longest word where several start at one place", () => {
    const entries = [
      { word: "CI", reading: "シーアイ" },
      { word: "CI-bot", reading: "シーアイボット" },
    ];
    expect(say(entries, "CI-bot と CI")).toBe("シーアイボット と シーアイ");
    expect(say([...entries].reverse(), "CI-bot と CI")).toBe("シーアイボット と シーアイ");
  });

  // 何を保証するか: 辞書に無い語はそのまま残る。空の辞書は何も変換しない。
  test("leaves words the dictionary does not hold as they are", () => {
    expect(say([DAEMON], "plugin と sidecar")).toBe("plugin と sidecar");
    expect(say([], "daemon")).toBe("daemon");
    expect(compileSayDictionary([]).pattern).toBeNull();
  });

  // 何を保証するか: 語に正規表現のメタ文字が含まれてもリテラルとしてマッチする。
  test("takes the characters of a word literally", () => {
    expect(say([{ word: "C++", reading: "シープラプラ" }], "C++ と Cxx")).toBe(
      "シープラプラ と Cxx",
    );
    expect(say([{ word: "a.b", reading: "エービー" }], "axb a.b")).toBe("axb エービー");
  });

  // 何を保証するか: 同じ語 (大文字・小文字違いを含む) が重複した場合は後の行が勝つ。
  test("a later entry for a word wins", () => {
    const entries = [DAEMON, { word: "Daemon", reading: "ディーモン" }];
    expect(say(entries, "daemon")).toBe("ディーモン");
  });
});

describe("readSayDictionaryLines", () => {
  // 何を保証するか: `word<TAB>読み` を entry、`#` 始まりと空行を無視行として扱い、
  // 末尾改行で空行が増えず、CRLF の \r は改行の一部として処理される。
  test("reads entries, comments and empty lines", () => {
    const lines = readSayDictionaryLines("# c\r\ndaemon\tデーモン\r\n\n  \njj\tジェイ ジェイ\n");
    expect(lines.map((l) => l.kind)).toEqual(["other", "entry", "other", "other", "entry"]);
    expect(sayDictionaryEntries(lines)).toEqual([
      { word: "daemon", reading: "デーモン" },
      { word: "jj", reading: "ジェイ ジェイ" },
    ]);
    expect(sayDictionaryProblems(lines)).toEqual([]);
    expect(readSayDictionaryLines("")).toEqual([]);
  });

  // 何を保証するか: 解釈できない行は捨てずに行番号と理由付きで返す (警告用)。
  // タブ不足・タブ過多・語が空・読みが空白のみ、の各ケースで理由を報告する。
  test("reports each line that does not read, by its line number", () => {
    const lines = readSayDictionaryLines("no tab\na\tb\tc\n\tよみ\nword\t  \nok\tオーケー\n");
    expect(sayDictionaryEntries(lines)).toEqual([{ word: "ok", reading: "オーケー" }]);
    const problems = sayDictionaryProblems(lines);
    expect(problems.map((p) => p.line)).toEqual([1, 2, 3, 4]);
    expect(problems[0]?.reason).toContain("one tab");
    expect(problems[1]?.reason).toContain("one tab");
    expect(problems[2]?.reason).toContain("the word");
    expect(problems[3]?.reason).toContain("the reading");
  });
});

describe("userSayDictionary", () => {
  // 何を保証するか: ユーザー辞書が無い間は同梱の初期辞書 (11 語) が効く。
  // ユーザー辞書の行は同梱辞書の上に重ねられ (同梱辞書を上書きし)、同一語はファイル側が優先される (大小文字不問)。
  // 不正な行は行番号付きで報告され、残りの正常な行はそのまま有効になる。
  test("lays the file over the shipped words, the file winning", () => {
    const shipped = userSayDictionary(undefined);
    expect(applySayDictionary(shipped.dictionary, "1Password の daemon と jj の PR")).toBe(
      "ワンパスワード の デーモン と ジェイジェイ の ピーアール",
    );
    expect(shipped.problems).toEqual([]);
    const user = userSayDictionary("DAEMON\tでーもん\nbroken\npush\tプッシュ\n");
    expect(applySayDictionary(user.dictionary, "daemon に push、CI も")).toBe(
      "でーもん に プッシュ、シーアイ も",
    );
    expect(user.problems.map((p) => p.line)).toEqual([2]);
  });
});
