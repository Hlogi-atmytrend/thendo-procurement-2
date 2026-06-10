/**
 * Scrapes all Credit Providers from the NCR Register of Registrants
 * and saves the results to ncr_credit_providers.csv.
 *
 * Run locally (not from a cloud sandbox) where ncr.org.za is reachable:
 *   npm install playwright
 *   npx playwright install chromium
 *   node scripts/scrape_ncr_credit_providers.js
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const TARGET_URL = 'https://www.ncr.org.za/register_of_registrants/';
const OUTPUT_FILE = path.join(__dirname, '..', 'ncr_credit_providers.csv');

function escapeCSV(value) {
  if (value === null || value === undefined) return '';
  const str = String(value).trim().replace(/\s+/g, ' ');
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function rowToCSV(row) {
  return row.map(escapeCSV).join(',');
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function extractTableData(page) {
  return page.$$eval('table', tables => {
    if (!tables.length) return null;
    // Pick the largest table (most rows = data table)
    const dataTable = tables.reduce((best, t) =>
      t.rows.length > best.rows.length ? t : best, tables[0]);

    const rows = Array.from(dataTable.rows);
    return rows.map(row =>
      Array.from(row.cells).map(cell => cell.innerText.trim().replace(/\s+/g, ' '))
    );
  });
}

async function getPageCount(page) {
  // Look for pagination info: "Page X of Y" or numbered page links
  const paginationText = await page.$eval(
    '#register-table_info, .dataTables_info, [id*="info"], [class*="pagination"]',
    el => el.textContent
  ).catch(() => null);

  if (paginationText) {
    // "Showing 1 to 50 of 12345 entries"
    const totalMatch = paginationText.match(/of\s+([\d,]+)\s+entr/i);
    if (totalMatch) {
      const total = parseInt(totalMatch[1].replace(/,/g, ''), 10);
      console.log(`Total entries reported: ${total}`);
    }
  }

  // Count page links
  const pageLinks = await page.$$eval(
    '.dataTables_paginate a, .pagination a, [id*="paginate"] a',
    links => links.map(a => a.textContent.trim()).filter(t => /^\d+$/.test(t))
  ).catch(() => []);

  return pageLinks;
}

(async () => {
  console.log('Launching browser...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    ignoreHTTPSErrors: true,
    locale: 'en-ZA',
    viewport: { width: 1280, height: 900 }
  });
  const page = await context.newPage();

  // ── 1. Load the page ────────────────────────────────────────────────────────
  console.log(`Navigating to ${TARGET_URL} ...`);
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2000);

  console.log('Page title:', await page.title());

  // ── 2. Select "Credit Provider" registrant type ──────────────────────────
  // The form typically has a <select> for registrant type.
  // Try multiple candidate selectors in order of specificity.
  const typeSelectors = [
    'select[name="registrant_type"]',
    'select[name="type"]',
    'select[name="cat"]',
    'select[name="category"]',
    'select[id*="type"]',
    'select[id*="registrant"]',
    'select[id*="category"]',
    'select'
  ];

  let selectedType = false;
  for (const sel of typeSelectors) {
    const dropdown = await page.$(sel);
    if (!dropdown) continue;

    const options = await dropdown.$$eval('option',
      opts => opts.map(o => ({ value: o.value, text: o.innerText.trim() }))
    );

    const cpOption = options.find(o =>
      /credit\s*provider/i.test(o.text) || /credit\s*provider/i.test(o.value)
    );

    if (cpOption) {
      console.log(`Selecting "${cpOption.text}" (value="${cpOption.value}") from <${sel}>`);
      await dropdown.selectOption(cpOption.value);
      selectedType = true;
      await sleep(1000);
      break;
    }

    // If no "Credit Provider" found, log all options for debugging
    console.log(`Selector "${sel}" options:`, options.map(o => o.text).join(' | '));
  }

  if (!selectedType) {
    console.warn('WARNING: Could not find "Credit Provider" option. Proceeding anyway...');
  }

  // ── 3. Submit / trigger the search ──────────────────────────────────────
  const submitSelectors = [
    'input[type="submit"]',
    'button[type="submit"]',
    'button:has-text("Search")',
    'button:has-text("Filter")',
    'button:has-text("Go")',
    'input[value*="Search" i]',
    'input[value*="Filter" i]'
  ];

  for (const sel of submitSelectors) {
    const btn = await page.$(sel);
    if (btn) {
      const label = (await btn.textContent() || await btn.getAttribute('value') || '').trim();
      console.log(`Clicking submit button: "${label}" (${sel})`);
      await btn.click();
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
      await sleep(2000);
      break;
    }
  }

  // ── 4. Handle DataTables "show N entries" — choose largest page size ─────
  const lengthSelectSelectors = [
    'select[name*="length"]',
    'select[name*="Length"]',
    '#register-table_length select',
    '.dataTables_length select'
  ];

  for (const sel of lengthSelectSelectors) {
    const lenSel = await page.$(sel);
    if (lenSel) {
      const options = await lenSel.$$eval('option', opts =>
        opts.map(o => ({ value: o.value, num: parseInt(o.value, 10) || 0 }))
      );
      const largest = options.reduce((a, b) => b.num > a.num ? b : a, options[0]);
      if (largest && largest.num > 0) {
        console.log(`Setting page size to ${largest.num}`);
        await lenSel.selectOption(String(largest.value));
        await sleep(2000);
      }
      break;
    }
  }

  // ── 5. Paginate and collect all rows ─────────────────────────────────────
  const allRows = [];
  let headers = [];
  let pageNum = 1;
  let hasMore = true;

  while (hasMore) {
    console.log(`  Extracting page ${pageNum}...`);
    await sleep(1000);

    const tableData = await extractTableData(page);

    if (!tableData || tableData.length === 0) {
      console.warn(`  No table data found on page ${pageNum}. Stopping.`);
      break;
    }

    // First row is header — capture once
    if (headers.length === 0 && pageNum === 1) {
      const firstRow = tableData[0];
      // Distinguish header from data: header cells are typically short labels
      // and DataTables often marks them differently, but we check via <th>
      const thCount = await page.$$eval('table th', ths => ths.length).catch(() => 0);
      if (thCount > 0) {
        headers = await page.$$eval('table th', ths => ths.map(th => th.innerText.trim()));
        console.log(`  Headers (${headers.length}):`, headers.join(' | '));
        // Data rows = everything (thead is separate from tbody in DOM)
        allRows.push(...tableData);
      } else {
        // No <th>: treat first row as header
        headers = firstRow;
        console.log(`  Headers (${headers.length}):`, headers.join(' | '));
        allRows.push(...tableData.slice(1));
      }
    } else {
      // Subsequent pages: skip header row if it repeats
      const startIdx = tableData[0].join('') === headers.join('') ? 1 : 0;
      allRows.push(...tableData.slice(startIdx));
    }

    console.log(`  Cumulative rows so far: ${allRows.length}`);

    // ── Advance to next page ───────────────────────────────────────────────
    // Try DataTables "Next" button first
    const nextButtonSelectors = [
      '#register-table_next:not(.disabled)',
      '.dataTables_paginate .next:not(.disabled)',
      '[id*="_next"]:not(.disabled)',
      'a:has-text("Next"):not(.disabled)',
      'button:has-text("Next"):not([disabled])',
      'li.next:not(.disabled) a',
      '.pagination .next:not(.disabled) a',
      '[aria-label="Next"]:not([aria-disabled="true"])'
    ];

    let clickedNext = false;
    for (const sel of nextButtonSelectors) {
      const btn = await page.$(sel);
      if (btn) {
        const isDisabled = await btn.evaluate(el =>
          el.classList.contains('disabled') ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.getAttribute('disabled') !== null
        );
        if (!isDisabled) {
          await btn.click();
          await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
          await sleep(1500);
          clickedNext = true;
          pageNum++;
          break;
        }
      }
    }

    if (!clickedNext) {
      console.log('  No more pages (Next button not found or disabled).');
      hasMore = false;
    }
  }

  await browser.close();

  // ── 6. Write CSV ──────────────────────────────────────────────────────────
  if (allRows.length === 0) {
    console.error('No data extracted. CSV not written.');
    process.exit(1);
  }

  const csvLines = [];

  // Write header line from <th> elements (if captured separately)
  if (headers.length > 0 && allRows[0].join('') !== headers.join('')) {
    csvLines.push(rowToCSV(headers));
  }

  for (const row of allRows) {
    csvLines.push(rowToCSV(row));
  }

  fs.writeFileSync(OUTPUT_FILE, csvLines.join('\n') + '\n', 'utf8');
  console.log(`\nDone. ${allRows.length} rows written to: ${OUTPUT_FILE}`);
})();
