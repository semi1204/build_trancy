import test from "node:test";
import assert from "node:assert/strict";
import { loadWorker } from "./worker-harness.js";

const REAL_CASES = [
  {
    label: "M7lc1UVf-VE 87자/절경계 1개",
    orig: "This is pretty much the default behavior when controls=1, or if you leave out controls.",
    trans: "controls=1로 설정하거나 controls를 생략하면 이것이 거의 기본 동작입니다.",
  },
  {
    label: "M7lc1UVf-VE 170자/절경계 없음",
    orig: "But for this particular show, we're going to be focusing on customizing the iframe-embedded player, which is our current recommended way of embedding videos on web pages.",
    trans: "하지만 이번 방송에서는 현재 웹페이지에 동영상을 삽입하는 데 권장되는 방식인 iframe 임베디드 플레이어의 맞춤설정에 집중하겠습니다.",
  },
  {
    label: "M7lc1UVf-VE 189자",
    orig: "And it can take some time for these underlying Flash players to all initialize, and can add some latency to the point where things look like they're ready to be interacted with on the page.",
    trans: "그리고 내부 Flash 플레이어들이 모두 초기화되는 데 시간이 걸릴 수 있어서, 페이지가 상호작용할 준비가 된 것처럼 보이기까지 지연이 추가될 수 있습니다.",
  },
  {
    label: "M7lc1UVf-VE 115자",
    orig: "If you take the same thing and you change it to controls=2 explicitly, then you should see much better performance.",
    trans: "같은 것을 controls=2로 명시적으로 바꾸면 성능이 훨씬 더 좋아지는 것을 볼 수 있습니다.",
  },
  {
    label: "M7lc1UVf-VE 100자",
    orig: "And be sure to check out the annotations on the video for links to everything that we covered today.",
    trans: "그리고 오늘 다룬 모든 내용의 링크는 영상 주석에서 꼭 확인해 보세요.",
  },
  {
    label: "gIwvFMiJNVU(es) 183자",
    orig: "Derek: El efecto mariposa es la idea de que pequeñas causas, como el aleteo de las alas de una mariposa en Brasil, pueden tener consecuencias enormes, como provocar un tornado en Texas.",
    trans: "데릭: 나비 효과란 브라질에서 나비가 날갯짓하는 것 같은 작은 원인이 텍사스에 토네이도를 일으키는 것처럼 엄청난 결과를 낳을 수 있다는 개념입니다.",
  },
  {
    label: "gIwvFMiJNVU(es) 204자/4조각",
    orig: "Bien, esa idea proviene directamente del título de un artículo científico publicado hace casi 50 años y ha capturado la imaginación del público, quizás más que cualquier otro concepto científico reciente.",
    trans: "자, 이 개념은 거의 50년 전에 발표된 한 과학 논문의 제목에서 직접 비롯되었고, 어쩌면 최근의 다른 어떤 과학 개념보다도 대중의 상상력을 사로잡았습니다.",
  },
];

const w = loadWorker();

test("★ 분할이 번역을 지우지 않는다 — 실측 실패 케이스 전부", () => {
  const failures = [];
  for (const c of REAL_CASES) {
    const parts = w.splitLine({ start: 10, end: 20, orig: c.orig, trans: c.trans });
    const empty = parts.filter((p) => !String(p.trans ?? "").trim());
    if (empty.length) {
      failures.push(`${c.label}: ${parts.length}조각 중 ${empty.length}개 빈칸`);
    }
  }
  assert.deepEqual(failures, [], `번역이 사라진 줄:\n  ${failures.join("\n  ")}`);
});

test("분할해도 원문이 소실되지 않는다", () => {
  for (const c of REAL_CASES) {
    const parts = w.splitLine({ start: 10, end: 20, orig: c.orig, trans: c.trans });
    const joined = parts.map((p) => p.orig).join(" ").replace(/\s+/g, " ").trim();
    assert.equal(
      joined.replace(/\s/g, ""),
      c.orig.replace(/\s/g, ""),
      `원문이 바뀌었다 — ${c.label}`,
    );
  }
});

test("분할된 줄의 시간은 원본 구간 안에서 이어진다", () => {
  for (const c of REAL_CASES) {
    const parts = w.splitLine({ start: 10, end: 20, orig: c.orig, trans: c.trans });
    assert.equal(parts[0].start, 10, `시작이 밀렸다 — ${c.label}`);
    assert.equal(parts.at(-1).end, 20, `끝이 밀렸다 — ${c.label}`);
    for (let i = 0; i < parts.length; i++) {
      assert.ok(parts[i].end >= parts[i].start, `end < start — ${c.label}[${i}]`);
      if (i) assert.equal(parts[i].start, parts[i - 1].end, `시간이 끊겼다 — ${c.label}[${i}]`);
    }
  }
});

test("짧은 줄은 건드리지 않는다", () => {
  const line = { start: 1, end: 2, orig: "Short enough.", trans: "충분히 짧습니다." };
  const out = w.splitLine(line);
  assert.equal(out.length, 1);
  assert.equal(out[0], line, "같은 객체를 그대로 돌려줘야 한다");
});

test("번역이 아예 없으면 원문만 나눈다 (빈칸은 여기선 정상)", () => {
  const orig = REAL_CASES[1].orig;
  const parts = w.splitLine({ start: 0, end: 10, orig, trans: "" });
  assert.ok(parts.length >= 2, "긴 원문이 안 나뉘었다");
  assert.ok(parts.every((p) => p.trans === ""), "없는 번역이 생겼다");
});

test("enforceShortLines 도 같은 보장을 지킨다 (실제 호출 경로)", async () => {
  const lines = REAL_CASES.map((c, i) => ({
    start: i * 10, end: i * 10 + 8, orig: c.orig, trans: c.trans,
  }));
  const out = await w.enforceShortLines({}, lines);
  const empty = out.filter((l) => !String(l.trans ?? "").trim());
  assert.equal(empty.length, 0,
    `enforceShortLines 결과에 빈 번역 ${empty.length}개:\n  ` +
    empty.map((l) => l.orig.slice(0, 60)).join("\n  "));
});
