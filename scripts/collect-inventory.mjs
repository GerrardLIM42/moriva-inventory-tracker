/**
 * MORIVA 쿠팡 재고 자동 수집 스크립트 (GitHub Actions용)
 * ------------------------------------------------------
 * Node.js 내장 crypto 모듈을 사용합니다 (Worker와 달리 여기선 Node 런타임이라 가능).
 * 실행: node scripts/collect-inventory.mjs
 *
 * 필요한 환경변수 (GitHub Secrets에서 주입됨):
 *   COUPANG_ACCESS_KEY
 *   COUPANG_SECRET_KEY
 *   COUPANG_VENDOR_ID
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const API_HOST = "https://api-gateway.coupang.com";
const DATA_DIR = path.resolve("data");

// ---------- 1. HMAC 서명 ----------

function getCoupangDatetime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const yy = String(d.getUTCFullYear()).slice(2);
  const mm = pad(d.getUTCMonth() + 1);
  const dd = pad(d.getUTCDate());
  const hh = pad(d.getUTCHours());
  const mi = pad(d.getUTCMinutes());
  const ss = pad(d.getUTCSeconds());
  return `${yy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

function buildAuthorizationHeader({ method, urlPath, query, accessKey, secretKey }) {
  const datetime = getCoupangDatetime();
  const message = `${datetime}${method}${urlPath}${query}`;
  const signature = crypto.createHmac("sha256", secretKey).update(message).digest("hex");
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${datetime}, signature=${signature}`;
}

async function callCoupangApi(method, urlPath, queryObj = {}) {
  const accessKey = process.env.COUPANG_ACCESS_KEY;
  const secretKey = process.env.COUPANG_SECRET_KEY;
  const vendorId = process.env.COUPANG_VENDOR_ID;

  if (!accessKey || !secretKey || !vendorId) {
    throw new Error("환경변수 COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY / COUPANG_VENDOR_ID 가 설정되지 않았습니다.");
  }

  const query = new URLSearchParams(queryObj).toString();
  const authorization = buildAuthorizationHeader({
    method,
    urlPath,
    query,
    accessKey,
    secretKey,
  });

  const url = `${API_HOST}${urlPath}${query ? "?" + query : ""}`;

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: authorization,
      "X-Requested-By": vendorId,
      "Content-Type": "application/json;charset=UTF-8",
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`쿠팡 API 오류 [${res.status}] ${urlPath}: ${errText}`);
  }
  return res.json();
}

// ---------- 2. 상품/재고 조회 ----------

async function fetchSellerProducts(vendorId, nextToken = null) {
  const urlPath = `/v2/providers/seller_api/apis/api/v1/marketplace/seller-products`;
  return callCoupangApi("GET", urlPath, {
    vendorId,
    maxPerPage: "50",
    ...(nextToken ? { token: nextToken } : {}),
  });
}

async function fetchSellerProductDetail(sellerProductId) {
  const urlPath = `/v2/providers/seller_api/apis/api/v1/marketplace/seller-products/${sellerProductId}`;
  return callCoupangApi("GET", urlPath);
}

// 로켓그로스(로켓창고) 실제 재고 + 최근 30일 판매량
// 문서: https://developers.coupang.com/ko/api/rocket-growth/rg-inventory-api (분당 50회 제한)
async function fetchRocketGrowthInventory(vendorId) {
  const urlPath = `/v2/providers/rg_open_api/apis/api/v1/vendors/${vendorId}/rg/inventory/summaries`;
  const map = new Map();
  let nextToken = null;
  do {
    const page = await callCoupangApi("GET", urlPath, nextToken ? { nextToken } : {});
    for (const row of page.data ?? []) {
      map.set(String(row.vendorItemId), {
        orderableQuantity: row.inventoryDetails?.totalOrderableQuantity ?? null,
        sales30d: row.salesCountMap?.SALES_COUNT_LAST_THIRTY_DAYS ?? null,
      });
    }
    nextToken = page.nextToken || null;
  } while (nextToken);
  return map;
}

// ---------- 3. 날짜 유틸 (KST 기준) ----------

function todayKST() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function yesterdayKST() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

// ---------- 4. 메인 로직 ----------

async function main() {
  const vendorId = process.env.COUPANG_VENDOR_ID;
  await fs.mkdir(DATA_DIR, { recursive: true });

  const today = todayKST();
  const yesterday = yesterdayKST();

  // 4-1. 전체 상품 목록 페이징 수집
  const allOptions = [];
  let nextToken = null;
  do {
    const page = await fetchSellerProducts(vendorId, nextToken);
    const items = page.data ?? [];

    for (const product of items) {
      const detail = await fetchSellerProductDetail(product.sellerProductId);
      // 로켓그로스 상품은 rocketGrowthItemData, 판매자배송 상품은 marketplaceItemData 안에 옵션ID·가격이 있다.
      for (const option of detail.data?.items ?? []) {
        const rg = option.rocketGrowthItemData ?? null;
        const mp = option.marketplaceItemData ?? null;
        allOptions.push({
          sellerProductId: product.sellerProductId,
          vendorItemId: rg?.vendorItemId ?? mp?.vendorItemId ?? option.vendorItemId ?? null,
          marketplaceVendorItemId: rg && mp ? mp.vendorItemId ?? null : null,
          itemName: option.itemName ?? product.sellerProductName ?? "",
          channel: rg && mp ? "로켓그로스+판매자배송" : rg ? "로켓그로스" : "판매자배송",
          salePrice: rg?.priceData?.salePrice ?? mp?.priceData?.salePrice ?? option.salePrice ?? null,
          // 판매자배송 재고(입력해 둔 판매가능수량). 로켓그로스 재고는 아래에서 채운다.
          marketplaceStock: mp ? Number(mp.maximumBuyCount ?? option.maximumBuyCount) || 0 : null,
        });
      }
    }
    nextToken = page.nextToken || null;
  } while (nextToken);

  // 4-2. 로켓창고 실제 재고 붙이기
  let rgInventory = new Map();
  try {
    rgInventory = await fetchRocketGrowthInventory(vendorId);
    console.log(`로켓창고 재고 ${rgInventory.size}건 조회됨.`);
  } catch (err) {
    // 재고 API 권한이 없거나 일시 오류여도 상품·가격 수집은 계속한다. 재고는 빈 값으로 남는다.
    console.error(`⚠️ 로켓창고 재고 조회 실패 — 재고는 빈 값으로 기록됩니다.\n${err.message}`);
  }
  for (const row of allOptions) {
    const inv = rgInventory.get(String(row.vendorItemId));
    row.rocketGrowthStock = inv?.orderableQuantity ?? null;
    row.sales30d = inv?.sales30d ?? null;
    // 대시보드가 쓰는 대표 재고: 로켓그로스 재고 우선, 없으면 판매자배송 재고
    row.stockQuantity = row.rocketGrowthStock ?? row.marketplaceStock ?? null;
  }

  // 4-3. 오늘자 스냅샷 저장
  const todaySnapshotPath = path.join(DATA_DIR, `snapshot-${today}.json`);
  await fs.writeFile(todaySnapshotPath, JSON.stringify(allOptions, null, 2), "utf-8");

  // 4-4. 어제자 스냅샷과 비교  (옛 스냅샷엔 vendorItemId가 없어 첫날은 비교 불가로 나온다)
  const yesterdaySnapshotPath = path.join(DATA_DIR, `snapshot-${yesterday}.json`);
  let prevMap = new Map();
  try {
    const prevRaw = await fs.readFile(yesterdaySnapshotPath, "utf-8");
    for (const row of JSON.parse(prevRaw)) {
      if (row.vendorItemId != null) prevMap.set(String(row.vendorItemId), row.stockQuantity);
    }
  } catch {
    console.log(`전일(${yesterday}) 스냅샷이 없어 이번 회차는 판매량 추정 없이 기록만 합니다.`);
  }

  const report = allOptions.map((row) => {
    const key = String(row.vendorItemId);
    const prevStock = prevMap.has(key) ? prevMap.get(key) : null;
    const estimatedSold =
      typeof prevStock === "number" && typeof row.stockQuantity === "number"
        ? Math.max(prevStock - row.stockQuantity, 0)
        : null;
    return { ...row, prevStock, estimatedSold, date: today };
  });

  // 4-5. 날짜별 리포트 + 대시보드가 바로 읽을 최신 리포트 저장
  const reportPath = path.join(DATA_DIR, `report-${today}.json`);
  const latestReportPath = path.join(DATA_DIR, `report-latest.json`);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2), "utf-8");
  await fs.writeFile(latestReportPath, JSON.stringify(report, null, 2), "utf-8");

  console.log(`완료: 상품 옵션 ${allOptions.length}개 수집, ${today} 리포트 저장됨.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
