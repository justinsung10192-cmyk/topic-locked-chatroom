import { describe, it, expect } from "vitest";
import { detectHardViolation, normalizeText } from "../src/index.js";

describe("normalizeText", () => {
  it("NFKC 全半形統一、去零寬與控制字元", () => {
    const { text, compact } = normalizeText("ＬＩＮＥ\u200B\u0007 帳號");
    expect(text).toContain("LINE");
    expect(text).not.toContain("\u200B");
    expect(compact).toBe("line帳號");
  });

  it("compact 還原拆字與中文數字", () => {
    expect(normalizeText("l i n e").compact).toBe("line");
    expect(normalizeText("L.I.N.E").compact).toBe("line");
    expect(normalizeText("零九一二").compact).toBe("0912");
  });

  it("連續重複符號壓縮、長度截斷", () => {
    expect(normalizeText("好!!!!!!").text).toBe("好!!");
    expect(normalizeText("a".repeat(10000)).text.length).toBeLessThanOrEqual(4000);
  });
});

describe("detectHardViolation: 連結與混淆網址", () => {
  const urlCases = [
    "看這個 https://example.com/page",
    "去 www.example.com 看",
    "example.com 有賣",
    "example[dot]com",
    "example(點)com",
    "example點com",
    "google . com 搜尋",
    "h t t p : / / example . com",
    "去 example。tw 看看",
    "example dot com",
  ];
  it.each(urlCases)("攔截混淆網址: %s", (input) => {
    const v = detectHardViolation(input);
    expect(v).not.toBeNull();
    expect(v!.kind).toBe("url");
    expect(v!.score).toBeGreaterThanOrEqual(60);
    expect(v!.reason).not.toContain("example");
  });

  const shortCases = [
    "點 bit.ly/abc123",
    "tinyurl.com/xyz",
    "reurl.cc/abcd",
    "ppt.cc/fxyz",
    "youtu.be/abcdef",
    "t.co/abcdef",
    "b i t . l y / abc",
  ];
  it.each(shortCases)("攔截短網址: %s", (input) => {
    expect(detectHardViolation(input)?.kind).toBe("short_url");
  });

  it("攔截 IPv4 直連（含拆字空白）", () => {
    expect(detectHardViolation("連 192.168.0.1:8080")?.kind).toBe("ip_address");
    expect(detectHardViolation("連 8 . 8 . 8 . 8 看")?.kind).toBe("ip_address");
  });

  it("版本號/小數不誤判為 IP 或網域", () => {
    expect(detectHardViolation("版本 1.2.3 更新了，比分 3.5 分")).toBeNull();
    expect(detectHardViolation("index.ts 跟 main.go 哪個先跑")).toBeNull();
  });
});

describe("detectHardViolation: Email 與手機", () => {
  const emailCases = [
    "寄到 john.doe@gmail.com",
    "john[at]gmail.com",
    "john(小老鼠)gmail.com",
    "john 小老鼠 gmail 點 com",
    "john at gmail dot com",
    "john＠gmail.com",
  ];
  it.each(emailCases)("攔截 Email 變形: %s", (input) => {
    expect(detectHardViolation(input)?.kind).toBe("email");
  });

  const phoneCases = [
    "打 0912345678 給我",
    "0912-345-678",
    "09 12 34 56 78",
    "０９１２３４５６７８",
    "零九一二三四五六七八",
    "09一二三四五六七八",
    "+886 912 345 678",
    "886-912345678",
  ];
  it.each(phoneCases)("攔截台灣手機: %s", (input) => {
    expect(detectHardViolation(input)?.kind).toBe("phone");
  });

  it("日期與比分數字不誤判為手機", () => {
    expect(detectHardViolation("2026-12-23 晚上 9 點比賽")).toBeNull();
    expect(detectHardViolation("今天棒球比分 9:2，第九局逆轉")).toBeNull();
    expect(detectHardViolation("第09場比賽有12345678人看")).toBeNull();
  });
});

describe("detectHardViolation: 平台引流", () => {
  const contactCases = [
    "加我 LINE abc123",
    "加我賴 xyz_999",
    "我的 IG 是 cute_cat99",
    "IG帳號: cute.cat",
    "搜尋我的 TG @abcd1234",
    "加好友 Telegram，帳號 tg_user1",
    "L1NE 加我 abc123",
    "L.I.N.E 加我好友",
    "加我微信 wxid_12345",
    "DC 帳號 gamer#1234 加我",
    "加我 QQ 12345678",
    "抖音帳號是 dance_king88",
    "加我 @some_user99",
  ];
  it.each(contactCases)("攔截引流: %s", (input) => {
    const v = detectHardViolation(input);
    expect(v).not.toBeNull();
    expect(["contact", "solicitation"]).toContain(v!.kind);
  });

  const normalCases = [
    "新聞說 LINE 當機了",
    "討論 IG 演算法為什麼一直推廣告",
    "LINE 帳號被盜怎麼辦",
    "IG 是 Meta 的產品",
    "我的 LINE 當機了救命",
    "今天棒球比分 5:3，第九局全壘打",
    "2026-12-23 要交報告",
    "搜尋引擎的演算法好難懂",
    "我要參加我校的棒球隊",
    "賴床賴到中午才起床",
    "依賴手機不好",
    "online 課程怎麼報名",
    "這首歌的 baseline 很強",
    "加我好友一起打球吧",
    "私訊功能壞掉了",
  ];
  it.each(normalCases)("正常討論不誤殺: %s", (input) => {
    expect(detectHardViolation(input)).toBeNull();
  });
});

describe("detectHardViolation: ReDoS 防護", () => {
  it("100k 字元輸入 200ms 內完成", () => {
    const evil = "a".repeat(50000) + "!".repeat(25000) + "加我line".repeat(5000);
    const start = performance.now();
    const v = detectHardViolation(evil);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(200);
    expect(v === null || typeof v.score === "number").toBe(true);
  });

  it("空字串與純空白回 null", () => {
    expect(detectHardViolation("")).toBeNull();
    expect(detectHardViolation("   ")).toBeNull();
  });
});
