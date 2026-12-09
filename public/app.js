"use strict";

// Seletores principais
const unifiedForm = document.querySelector("#unifiedForm");
const searchInput = document.querySelector("#searchInput");
const filterTable = document.querySelector("#filterTable");
const filterForm = document.querySelector("#filterForm");
const searchMode = document.querySelector("#searchMode");
const batchInfo = document.querySelector("#batchInfo");
const results = document.querySelector("#results");
const resultsBar = document.querySelector("#resultsBar");
const subtabFound = document.querySelector("#subtabFound");
const subtabMissing = document.querySelector("#subtabMissing");
const countFoundBadge = document.querySelector("#countFoundBadge");
const countMissingBadge = document.querySelector("#countMissingBadge");
const summary = document.querySelector("#summary");
const timing = document.querySelector("#timing");
const clearBtn = document.querySelector("#clearBtn");
const csvExportBtn = document.querySelector("#csvExportBtn");
const copyMissingBtn = document.querySelector("#copyMissingBtn");
const baseBadgeText = document.querySelector("#baseBadgeText");

// Auth & header
const userPill = document.querySelector("#userPill");
const userDisplayName = document.querySelector("#userDisplayName");
const userRoleTag = document.querySelector("#userRoleTag");
const manageBtn = document.querySelector("#manageBtn");
const usersBtn = document.querySelector("#usersBtn");
const passwordBtn = document.querySelector("#passwordBtn");
const logoutBtn = document.querySelector("#logoutBtn");
const mustChangeBanner = document.querySelector("#mustChangeBanner");
const bannerChangePassBtn = document.querySelector("#bannerChangePassBtn");

// Modal Tabelas
const manageModal = document.querySelector("#manageModal");
const closeModalBtn = document.querySelector("#closeModalBtn");
const modalCloseBtn = document.querySelector("#modalCloseBtn");
const dropzone = document.querySelector("#dropzone");
const fileInput = document.querySelector("#fileInput");
const stagedList = document.querySelector("#stagedList");
const stagedItems = document.querySelector("#stagedItems");
const tab19Warning = document.querySelector("#tab19Warning");
const importMode = document.querySelector("#importMode");
const applyUpdateBtn = document.querySelector("#applyUpdateBtn");
const progressSection = document.querySelector("#progressSection");
const progressBar = document.querySelector("#progressBar");
const progressLabel = document.querySelector("#progressLabel");
const modalAlert = document.querySelector("#modalAlert");
const modalCardsGrid = document.querySelector("#modalCardsGrid");
const checkInboxBtn = document.querySelector("#checkInboxBtn");
const historyTableBody = document.querySelector("#historyTableBody");
const refreshHistoryBtn = document.querySelector("#refreshHistoryBtn");

// Modal Usuários
const usersModal = document.querySelector("#usersModal");
const closeUsersModalBtn = document.querySelector("#closeUsersModalBtn");
const usersModalCloseBtn = document.querySelector("#usersModalCloseBtn");
const createUserForm = document.querySelector("#createUserForm");
const usersModalAlert = document.querySelector("#usersModalAlert");
const usersTableBody = document.querySelector("#usersTableBody");

// Modal Senha
const passwordModal = document.querySelector("#passwordModal");
const closePasswordModalBtn = document.querySelector("#closePasswordModalBtn");
const passwordModalCloseBtn = document.querySelector("#passwordModalCloseBtn");
const changePasswordForm = document.querySelector("#changePasswordForm");
const passwordModalAlert = document.querySelector("#passwordModalAlert");

// Estado da aplicação
let currentUser = null;
let busy = false;
let activeResultsView = "found";
let lastFoundRows = [];
let lastMissingCodes = [];
let sortColumn = null;
let sortDirection = 1;
let missingSortColumn = "index";
let missingSortDirection = 1;
let lastQuery = "";
let stagedFiles = [];
let pollInterval = null;

const resultColumns = [
  "_arquivo",
  "Terminologia",
  "Código TUSS",
  "Forma de envio",
  "Código do grupo",
  "Descrição do grupo",
  "Data de início de vigência",
  "Data de fim de vigência",
  "Data de fim de implantação",
];

const TABLE_BADGE_CLASSES = {
  "18": "bg-sky-100 text-sky-800",
  "19": "bg-violet-100 text-violet-800",
  "20": "bg-emerald-100 text-emerald-800",
  "22": "bg-amber-100 text-amber-800",
};

function formatNumber(num) {
  return Number(num || 0).toLocaleString("pt-BR");
}

function htmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function highlight(text, query) {
  const safeText = htmlEscape(text);
  if (!query) return safeText;
  const terms = query.split(/\s+/).map((t) => t.trim()).filter(Boolean);
  if (!terms.length) return safeText;
  const escapedTerms = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(${escapedTerms.join("|")})`, "gi");
  return safeText.replace(pattern, "<mark>$1</mark>");
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("Sessão expirada. Redirecionando para o login...");
  }
  return res;
}

function setAlertBox(el, type, message) {
  el.className =
    type === "success"
      ? "rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800"
      : "rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800";
  el.textContent = message;
  el.hidden = false;
}

async function loadCurrentUser() {
  try {
    const res = await apiFetch("/api/auth/me");
    if (!res.ok) return;
    const data = await res.json();
    currentUser = data.user;
    userDisplayName.textContent = currentUser.full_name || currentUser.username;
    const isAdmin = currentUser.role === "admin";
    userRoleTag.textContent = isAdmin ? "Admin" : "Usuário";
    userRoleTag.className = isAdmin
      ? "rounded-full px-2 py-0.5 text-[11px] font-bold bg-blue-100 text-blue-700"
      : "rounded-full px-2 py-0.5 text-[11px] font-bold bg-slate-200 text-slate-700";
    userPill.hidden = false;

    manageBtn.hidden = !isAdmin;
    usersBtn.hidden = !isAdmin;
    mustChangeBanner.hidden = !currentUser.must_change_password;
  } catch {
    // Redirect handled by apiFetch
  }
}

logoutBtn.addEventListener("click", async () => {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } finally {
    window.location.href = "/login";
  }
});

searchInput.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    unifiedForm.dispatchEvent(new Event("submit", { cancelable: true }));
  }
});

function styleSubtabs(view) {
  const foundActive = view === "found";
  subtabFound.setAttribute("aria-selected", String(foundActive));
  subtabMissing.setAttribute("aria-selected", String(!foundActive));

  subtabFound.className = foundActive
    ? "inline-flex items-center gap-2 rounded-lg border border-blue-600 bg-white px-3.5 py-2 text-xs font-semibold text-blue-700 shadow-xs transition cursor-pointer"
    : "inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-200 transition cursor-pointer";

  countFoundBadge.className = foundActive
    ? "rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-700"
    : "rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700";

  subtabMissing.className = !foundActive
    ? "inline-flex items-center gap-2 rounded-lg border border-red-500 bg-white px-3.5 py-2 text-xs font-semibold text-red-700 shadow-xs transition cursor-pointer"
    : "inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-200 transition cursor-pointer";

  countMissingBadge.className = !foundActive
    ? "rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-bold text-red-700"
    : "rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700";
}

function switchResultsView(view) {
  activeResultsView = view;
  styleSubtabs(view);
  if (view === "found") {
    csvExportBtn.textContent = "📥 Exportar Encontrados (CSV)";
    renderFoundTable(lastFoundRows, lastQuery);
  } else {
    csvExportBtn.textContent = "📥 Exportar Não Encontrados (CSV)";
    renderMissingTable(lastMissingCodes);
  }
}

subtabFound.addEventListener("click", () => switchResultsView("found"));
subtabMissing.addEventListener("click", () => switchResultsView("missing"));

function setEmptyResults(message) {
  results.className = "rounded-xl border border-dashed border-slate-300 bg-white py-10 px-4 text-center text-sm text-slate-500";
  results.textContent = message;
}

function renderFoundTable(rows, query) {
  if (!rows || !rows.length) {
    setEmptyResults("Nenhum resultado encontrado para os critérios informados.");
    return;
  }

  const sorted = [...rows];
  if (sortColumn) {
    sorted.sort((a, b) => {
      const valA = String(a[sortColumn] ?? "");
      const valB = String(b[sortColumn] ?? "");
      return valA.localeCompare(valB, "pt-BR", { numeric: true }) * sortDirection;
    });
  }

  const headers = resultColumns
    .map((column) => {
      const arrow = sortColumn === column ? (sortDirection === 1 ? " ▲" : " ▼") : "";
      return `<th class="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs font-bold text-slate-700">
        <button type="button" class="sort-button inline-flex items-center whitespace-nowrap rounded px-1 py-0.5 hover:bg-blue-50 hover:text-blue-700 cursor-pointer" data-column="${htmlEscape(column)}">${htmlEscape(column)}${arrow}</button>
      </th>`;
    })
    .join("");

  const body = sorted
    .map(
      (row) =>
        `<tr class="hover:bg-blue-50/40">` +
        resultColumns
          .map((column) => {
            const value = row[column] ?? "";
            if (column === "Código TUSS") {
              return `<td class="border-b border-slate-200 px-3 py-2 align-top font-mono font-bold text-teal-700 whitespace-nowrap">${highlight(value, query)}</td>`;
            }
            return `<td class="border-b border-slate-200 px-3 py-2 align-top text-slate-800">${highlight(value, query)}</td>`;
          })
          .join("") +
        `</tr>`
    )
    .join("");

  results.className = "rounded-xl border border-slate-200 bg-white overflow-hidden shadow-sm";
  results.innerHTML = `<div class="overflow-auto max-h-[calc(100vh-280px)]"><table class="w-full min-w-[980px] border-collapse text-[13px]"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;

  results.querySelectorAll(".sort-button").forEach((button) => {
    button.addEventListener("click", () => {
      const col = button.dataset.column;
      if (sortColumn === col) {
        sortDirection *= -1;
      } else {
        sortColumn = col;
        sortDirection = 1;
      }
      renderFoundTable(lastFoundRows, lastQuery);
    });
  });
}

function renderMissingTable(codes) {
  if (!codes || !codes.length) {
    setEmptyResults("Nenhum código não encontrado.");
    return;
  }

  const activeFilterText = [];
  if (filterTable.value) activeFilterText.push(`Tabela ${filterTable.value}`);
  if (filterForm.value) activeFilterText.push(filterForm.value);
  const statusText = activeFilterText.length
    ? `Não localizado com filtros ativos (${activeFilterText.join(", ")})`
    : "Não localizado nas tabelas 18, 19, 20 e 22";

  const items = codes.map((code, idx) => ({
    index: idx + 1,
    code,
    digits: `${code.length} dígitos`,
    status: statusText,
  }));

  if (missingSortColumn === "code") {
    items.sort((a, b) => a.code.localeCompare(b.code, "pt-BR", { numeric: true }) * missingSortDirection);
  } else {
    items.sort((a, b) => (a.index - b.index) * missingSortDirection);
  }

  const arrowIndex = missingSortColumn === "index" ? (missingSortDirection === 1 ? " ▲" : " ▼") : "";
  const arrowCode = missingSortColumn === "code" ? (missingSortDirection === 1 ? " ▲" : " ▼") : "";

  const headers = `
    <th class="sticky top-0 z-10 w-16 border-b border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs font-bold text-slate-700"><button type="button" id="sortMissingIdx" class="rounded px-1 py-0.5 hover:bg-blue-50 hover:text-blue-700 cursor-pointer">#${arrowIndex}</button></th>
    <th class="sticky top-0 z-10 w-52 border-b border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs font-bold text-slate-700"><button type="button" id="sortMissingCode" class="rounded px-1 py-0.5 hover:bg-blue-50 hover:text-blue-700 cursor-pointer">Código Pesquisado${arrowCode}</button></th>
    <th class="sticky top-0 z-10 w-36 border-b border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs font-bold text-slate-700">Extensão</th>
    <th class="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs font-bold text-slate-700">Situação na Base</th>
    <th class="sticky top-0 z-10 w-44 border-b border-slate-200 bg-slate-50 px-3 py-2 text-center text-xs font-bold text-slate-700">Ação Sugerida</th>
  `;

  const body = items
    .map(
      (item) => `
      <tr class="hover:bg-blue-50/40">
        <td class="border-b border-slate-200 px-3 py-2 text-xs font-semibold text-slate-500">${item.index}</td>
        <td class="border-b border-slate-200 px-3 py-2"><span class="inline-block rounded border border-red-200 bg-red-100 px-2 py-0.5 font-mono text-xs font-bold text-red-800">${htmlEscape(item.code)}</span></td>
        <td class="border-b border-slate-200 px-3 py-2 text-xs text-slate-500">${item.digits}</td>
        <td class="border-b border-slate-200 px-3 py-2">
          <span class="inline-flex items-center gap-1.5 rounded-full border border-red-200 bg-red-50 px-2.5 py-0.5 text-xs font-semibold text-red-800">
            <span class="w-2 h-2 rounded-full bg-red-500"></span>
            ${htmlEscape(item.status)}
          </span>
        </td>
        <td class="border-b border-slate-200 px-3 py-2 text-center">
          <button type="button" data-approx="${htmlEscape(item.code)}" class="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-100 hover:border-blue-400 transition cursor-pointer">
            🔍 Buscar aproximado
          </button>
        </td>
      </tr>
    `
    )
    .join("");

  results.className = "rounded-xl border border-slate-200 bg-white overflow-hidden shadow-sm";
  results.innerHTML = `<div class="overflow-auto max-h-[calc(100vh-280px)]"><table class="w-full min-w-[780px] border-collapse text-[13px]"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;

  document.querySelector("#sortMissingIdx").addEventListener("click", () => {
    if (missingSortColumn === "index") missingSortDirection *= -1;
    else {
      missingSortColumn = "index";
      missingSortDirection = 1;
    }
    renderMissingTable(lastMissingCodes);
  });

  document.querySelector("#sortMissingCode").addEventListener("click", () => {
    if (missingSortColumn === "code") missingSortDirection *= -1;
    else {
      missingSortColumn = "code";
      missingSortDirection = 1;
    }
    renderMissingTable(lastMissingCodes);
  });

  results.querySelectorAll("[data-approx]").forEach((btn) => {
    btn.addEventListener("click", () => searchApproximate(btn.dataset.approx));
  });
}

function searchApproximate(code) {
  searchInput.value = code;
  filterTable.value = "";
  filterForm.value = "";
  searchMode.value = "text";
  unifiedForm.dispatchEvent(new Event("submit", { cancelable: true }));
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function copyMissingList(btnElement) {
  if (!lastMissingCodes.length) return;
  const textToCopy = lastMissingCodes.join("\n");
  const originalText = btnElement.textContent;
  try {
    await navigator.clipboard.writeText(textToCopy);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = textToCopy;
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }
  btnElement.textContent = "✓ Lista Copiada!";
  setTimeout(() => {
    btnElement.textContent = originalText;
  }, 2200);
}

copyMissingBtn.addEventListener("click", () => copyMissingList(copyMissingBtn));

function exportFoundCSV() {
  if (!lastFoundRows.length) return;
  const csv = [
    resultColumns.join(";"),
    ...lastFoundRows.map((row) =>
      resultColumns
        .map((column) => {
          const value = String(row[column] ?? "").replace(/"/g, '""');
          return /[";\n\r]/.test(value) ? `"${value}"` : value;
        })
        .join(";")
    ),
  ].join("\n");
  downloadCSV(csv, "resultado_tuss_encontrados.csv");
}

function exportMissingCSV() {
  if (!lastMissingCodes.length) return;
  const csv = [
    "#;Código TUSS;Extensão;Situação",
    ...lastMissingCodes.map((code, idx) => `${idx + 1};"${code}";"${code.length} dígitos";"Não localizado na pesquisa"`),
  ].join("\n");
  downloadCSV(csv, "codigos_nao_encontrados.csv");
}

function downloadCSV(csvContent, filename) {
  const blob = new Blob(["\ufeff" + csvContent], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

csvExportBtn.addEventListener("click", () => {
  if (activeResultsView === "missing") exportMissingCSV();
  else exportFoundCSV();
});

function setBusy(state) {
  busy = state;
  unifiedForm.querySelectorAll("button, textarea, select").forEach((item) => {
    item.disabled = state;
  });
}

unifiedForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) return;
  setBusy(true);
  const started = performance.now();
  summary.textContent = "Pesquisando...";
  timing.textContent = "";
  batchInfo.innerHTML = "";

  const text = searchInput.value.trim();
  const table = filterTable.value;
  const formVal = filterForm.value;
  const mode = searchMode.value;

  try {
    const res = await apiFetch("/api/unified-search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, table, form: formVal, mode }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Erro na consulta.");

    const elapsed = ((performance.now() - started) / 1000).toFixed(2);
    timing.textContent = `Tempo: ${elapsed}s`;

    lastFoundRows = data.results || [];
    sortColumn = null;
    sortDirection = 1;
    missingSortColumn = "index";
    missingSortDirection = 1;

    if (data.mode === "batch") {
      lastMissingCodes = data.missing || [];
      lastQuery = "";

      const totalPesquisados = data.codes ? data.codes.length : 0;
      const totalEncontrados = data.foundCodes || 0;
      const totalLinhas = data.count || 0;
      const totalNaoEncontrados = lastMissingCodes.length;

      summary.innerHTML = `Modo: <strong class="text-slate-900">Lote exato</strong> | Códigos pesquisados: <strong class="text-slate-900">${formatNumber(totalPesquisados)}</strong> | Encontrados: <strong class="text-slate-900">${formatNumber(totalEncontrados)}</strong> | Resultados: <strong class="text-slate-900">${formatNumber(totalLinhas)}</strong> | Não encontrados: <strong class="${totalNaoEncontrados ? "text-red-700" : "text-emerald-700"}">${formatNumber(totalNaoEncontrados)}</strong>`;

      resultsBar.hidden = false;
      countFoundBadge.textContent = formatNumber(totalLinhas);
      countMissingBadge.textContent = formatNumber(totalNaoEncontrados);

      if (totalNaoEncontrados > 0) {
        subtabMissing.hidden = false;
        copyMissingBtn.hidden = false;

        const chipsLimit = 60;
        const displayChips = lastMissingCodes.slice(0, chipsLimit);
        const remaining = totalNaoEncontrados - chipsLimit;

        batchInfo.innerHTML = `
          <div class="mt-4 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-sm font-bold text-orange-900">
                <span>⚠️</span>
                <span><strong>${formatNumber(totalNaoEncontrados)}</strong> código(s) não foram localizados${table || formVal ? " nos filtros selecionados" : " na base de dados"}</span>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button type="button" id="openMissingGridBtn" class="rounded-md border border-orange-300 bg-white px-2.5 py-1 text-xs font-semibold text-orange-900 hover:bg-orange-100 transition cursor-pointer">📊 Abrir Grid de Não Encontrados</button>
                <button type="button" id="copyMissingChipsBtn" class="rounded-md border border-orange-300 bg-white px-2.5 py-1 text-xs font-semibold text-orange-900 hover:bg-orange-100 transition cursor-pointer">📋 Copiar Lista</button>
              </div>
            </div>
            <div class="mt-2.5 flex flex-wrap gap-1.5 max-h-24 overflow-y-auto rounded-md border border-orange-200 bg-white p-2">
              ${displayChips.map((c) => `<span class="select-all rounded border border-orange-200 bg-orange-50 px-1.5 py-0.5 font-mono text-xs font-bold text-orange-800">${htmlEscape(c)}</span>`).join("")}
              ${remaining > 0 ? `<span class="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-semibold text-slate-500">+${formatNumber(remaining)} outros códigos...</span>` : ""}
            </div>
          </div>
        `;

        document.querySelector("#openMissingGridBtn").addEventListener("click", () => {
          switchResultsView("missing");
          results.scrollIntoView({ behavior: "smooth", block: "start" });
        });
        document.querySelector("#copyMissingChipsBtn").addEventListener("click", function () {
          copyMissingList(this);
        });

        if (totalEncontrados === 0) switchResultsView("missing");
        else switchResultsView("found");
      } else {
        subtabMissing.hidden = true;
        copyMissingBtn.hidden = true;
        batchInfo.innerHTML = `
          <div class="mt-4 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm font-semibold text-emerald-800">
            <span>✓</span>
            <span>Todos os <strong>${formatNumber(totalPesquisados)}</strong> código(s) pesquisado(s) foram localizados com sucesso!</span>
          </div>
        `;
        switchResultsView("found");
      }
    } else {
      lastMissingCodes = [];
      lastQuery = data.query || "";

      resultsBar.hidden = false;
      subtabMissing.hidden = true;
      copyMissingBtn.hidden = true;
      countFoundBadge.textContent = formatNumber(data.count);
      countMissingBadge.textContent = "0";
      activeResultsView = "found";
      styleSubtabs("found");
      csvExportBtn.textContent = "📥 Exportar CSV";

      summary.innerHTML = `Modo: <strong class="text-slate-900">Texto / filtros</strong> | Encontrados <strong class="text-slate-900">${formatNumber(data.count)}</strong> resultados${data.limited ? " (exibindo os primeiros " + data.maxResults + ")" : ""}.`;
      renderFoundTable(lastFoundRows, lastQuery);
    }
  } catch (err) {
    summary.textContent = "Erro ao executar pesquisa.";
    batchInfo.innerHTML = `<div class="mt-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800">${htmlEscape(err.message)}</div>`;
  } finally {
    setBusy(false);
  }
});

clearBtn.addEventListener("click", () => {
  unifiedForm.reset();
  batchInfo.innerHTML = "";
  lastFoundRows = [];
  lastMissingCodes = [];
  sortColumn = null;
  sortDirection = 1;
  missingSortColumn = "index";
  missingSortDirection = 1;
  lastQuery = "";
  resultsBar.hidden = true;
  subtabMissing.hidden = true;
  copyMissingBtn.hidden = true;
  summary.textContent = "Cole códigos TUSS, digite um termo ou selecione um filtro e clique em Pesquisar.";
  timing.textContent = "";
  setEmptyResults("Nenhuma pesquisa executada ainda.");
  searchInput.focus();
});

function formatDiffBadge(diff) {
  if (diff === null || diff === undefined) return "";
  const num = Number(diff);
  if (Number.isNaN(num)) return "";
  if (num > 0) {
    return `<span class="inline-block rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-bold text-emerald-700">+${formatNumber(num)}</span>`;
  }
  if (num < 0) {
    return `<span class="inline-block rounded-full bg-red-50 border border-red-200 px-2 py-0.5 text-[11px] font-bold text-red-700">${formatNumber(num)}</span>`;
  }
  return `<span class="inline-block rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-600">0</span>`;
}

async function refreshStatus() {
  try {
    const res = await apiFetch("/api/status");
    if (!res.ok) return;
    const data = await res.json();
    const total = formatNumber(data.total_rows);
    const lastUp = data.last_update ? ` • Atualizado em ${data.last_update}` : "";
    baseBadgeText.textContent = `Base ativa: ${total} registros${lastUp}`;

    modalCardsGrid.innerHTML = "";
    ["18", "19", "20", "22"].forEach((num) => {
      const info = data.tables[num] || { name: "", count: 0, last_update: null, last_diff: null };
      const badgeCls = TABLE_BADGE_CLASSES[num] || "bg-slate-100 text-slate-700";
      const diffHtml = info.last_diff !== null && info.last_diff !== undefined ? formatDiffBadge(info.last_diff) : "";
      const card = document.createElement("div");
      card.className = "rounded-lg border border-slate-200 bg-white p-3";
      card.innerHTML = `
        <div class="flex items-center justify-between gap-2 mb-1">
          <span class="rounded-full px-2 py-0.5 text-[11px] font-bold ${badgeCls}">Tabela ${num}</span>
          <div class="flex items-center gap-1.5">
            ${diffHtml}
            <span class="text-sm font-bold text-slate-900">${formatNumber(info.count)}</span>
          </div>
        </div>
        <div class="text-xs text-slate-600">${htmlEscape(info.name)}</div>
        <div class="text-[11px] text-slate-400 mt-1">${info.last_update ? "Última carga: " + htmlEscape(info.last_update) : "Nenhuma carga registrada"}</div>
      `;
      modalCardsGrid.appendChild(card);
    });
  } catch {
    baseBadgeText.textContent = "Base TUSS local pronta";
  }
}

async function loadUpdateHistory() {
  if (!historyTableBody) return;
  try {
    const res = await apiFetch("/api/admin/history?limit=50");
    if (!res.ok) return;
    const data = await res.json();
    const list = data.history || [];

    if (!list.length) {
      historyTableBody.innerHTML = `<tr><td colspan="7" class="px-3 py-4 text-center text-slate-400">Nenhuma atualização registrada ainda.</td></tr>`;
      return;
    }

    historyTableBody.innerHTML = list
      .map((item) => {
        const badgeCls = TABLE_BADGE_CLASSES[item.table_no] || "bg-slate-100 text-slate-700";
        const modeLabel = item.mode === "append" ? "Anexar" : "Substituir";
        const modeCls =
          item.mode === "append"
            ? "bg-amber-50 text-amber-800 border-amber-200"
            : "bg-slate-100 text-slate-700 border-slate-200";
        const metaParts = [];
        if (item.username) metaParts.push(`<strong>${htmlEscape(item.username)}</strong>`);
        if (item.files) metaParts.push(`<span class="text-slate-500">${htmlEscape(item.files)}</span>`);

        return `
          <tr class="hover:bg-slate-50">
            <td class="px-3 py-2 whitespace-nowrap text-slate-600">${htmlEscape(item.updated_at)}</td>
            <td class="px-3 py-2 whitespace-nowrap"><span class="rounded-full px-2 py-0.5 text-[11px] font-bold ${badgeCls}">Tab ${htmlEscape(item.table_no)}</span></td>
            <td class="px-3 py-2 whitespace-nowrap"><span class="rounded-full border px-2 py-0.5 text-[11px] font-semibold ${modeCls}">${modeLabel}</span></td>
            <td class="px-3 py-2 text-right font-mono text-slate-600">${formatNumber(item.previous_count)}</td>
            <td class="px-3 py-2 text-right font-mono font-bold text-slate-900">${formatNumber(item.new_count)}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap">${formatDiffBadge(item.diff)}</td>
            <td class="px-3 py-2 text-slate-700">${metaParts.join(" · ") || "—"}</td>
          </tr>
        `;
      })
      .join("");
  } catch {
    historyTableBody.innerHTML = `<tr><td colspan="7" class="px-3 py-4 text-center text-red-500">Erro ao carregar histórico.</td></tr>`;
  }
}

refreshHistoryBtn.addEventListener("click", loadUpdateHistory);

// ==================== Modal Gerenciar Tabelas ====================
function openModal() {
  manageModal.classList.add("open");
  manageModal.setAttribute("aria-hidden", "false");
  refreshStatus();
  loadUpdateHistory();
  modalAlert.hidden = true;
  if (!stagedFiles.length) {
    importMode.value = "replace";
  }
  updateTab19Warning();
}

function closeModal() {
  manageModal.classList.remove("open");
  manageModal.setAttribute("aria-hidden", "true");
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

manageBtn.addEventListener("click", openModal);
closeModalBtn.addEventListener("click", closeModal);
modalCloseBtn.addEventListener("click", closeModal);
manageModal.addEventListener("click", (e) => {
  if (e.target === manageModal) closeModal();
});

dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("border-blue-500", "bg-blue-50");
});
dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("border-blue-500", "bg-blue-50");
});
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("border-blue-500", "bg-blue-50");
  if (e.dataTransfer.files && e.dataTransfer.files.length) {
    handleFilesSelected(e.dataTransfer.files);
  }
});

fileInput.addEventListener("change", () => {
  if (fileInput.files && fileInput.files.length) {
    handleFilesSelected(fileInput.files);
  }
});

async function handleFilesSelected(fileList) {
  modalAlert.hidden = true;
  progressSection.hidden = false;

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
    progressBar.style.width = `${Math.round(((i + 0.3) / fileList.length) * 100)}%`;
    progressLabel.textContent = `Enviando e validando ${file.name} (${sizeMb} MB) — arquivo ${i + 1} de ${fileList.length}...`;
    try {
      const uploadRes = await apiFetch(`/api/admin/upload?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      const data = await uploadRes.json();
      if (!uploadRes.ok) throw new Error(data.error || `Falha no envio de ${file.name}`);
      stagedFiles.push(data);
    } catch (err) {
      const msg =
        err.message === "Failed to fetch"
          ? `Conexão interrompida ao enviar ${file.name} (${sizeMb} MB). Se o arquivo for muito grande ou houver proxy reverso (ex.: Nginx), tente novamente ou copie o arquivo para data/inbox/ no servidor.`
          : err.message;
      setAlertBox(modalAlert, "error", msg);
    }
  }

  progressSection.hidden = true;
  fileInput.value = "";
  renderStagedList();
}

function updateTab19Warning() {
  const tab19Count = stagedFiles.filter((f) => String(f.table_no) === "19").length;
  tab19Warning.hidden = !(tab19Count === 1 && importMode.value === "replace");
}

importMode.addEventListener("change", updateTab19Warning);

function renderStagedList() {
  if (!stagedFiles.length) {
    stagedList.hidden = true;
    tab19Warning.hidden = true;
    applyUpdateBtn.disabled = true;
    return;
  }

  stagedList.hidden = false;
  stagedItems.innerHTML = "";
  stagedFiles.forEach((item, idx) => {
    const badgeCls = TABLE_BADGE_CLASSES[item.table_no] || "bg-slate-100 text-slate-700";
    const row = document.createElement("div");
    row.className = "flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs";
    row.innerHTML = `
      <div class="flex items-center gap-2 overflow-hidden">
        <span class="rounded-full px-2 py-0.5 text-[11px] font-bold shrink-0 ${badgeCls}">Tabela ${htmlEscape(item.table_no)}</span>
        <strong class="truncate text-slate-900">${htmlEscape(item.filename)}</strong>
        <span class="text-slate-500 truncate">(${htmlEscape(item.table_name)})</span>
      </div>
      <button type="button" class="rounded px-1.5 py-0.5 text-base leading-none text-slate-500 hover:bg-slate-200 hover:text-slate-900 cursor-pointer" title="Remover">&times;</button>
    `;
    row.querySelector("button").addEventListener("click", () => {
      stagedFiles.splice(idx, 1);
      renderStagedList();
    });
    stagedItems.appendChild(row);
  });

  updateTab19Warning();
  applyUpdateBtn.disabled = false;
}

checkInboxBtn.addEventListener("click", async () => {
  modalAlert.hidden = true;
  try {
    const res = await apiFetch("/api/admin/inbox");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Erro ao verificar inbox.");
    if (!data.files || !data.files.length) {
      setAlertBox(modalAlert, "error", "Nenhum arquivo .txt ou .xlsx encontrado na pasta data/inbox/.");
      return;
    }

    stagedFiles = data.files.map((f) => ({
      filename: f.filename,
      table_no: f.table_no,
      table_name: f.table_name,
      from_inbox: true,
    }));
    renderStagedList();
    setAlertBox(modalAlert, "success", `${stagedFiles.length} arquivo(s) identificado(s) na pasta data/inbox/.`);
  } catch (err) {
    setAlertBox(modalAlert, "error", "Erro ao verificar pasta inbox: " + err.message);
  }
});

applyUpdateBtn.addEventListener("click", async () => {
  if (!stagedFiles.length) return;
  applyUpdateBtn.disabled = true;
  modalCloseBtn.disabled = true;
  modalAlert.hidden = true;
  progressSection.hidden = false;
  progressBar.style.width = "5%";
  progressLabel.textContent = "Disparando atualização no banco de dados...";

  const hasInbox = stagedFiles.some((f) => f.from_inbox);
  const endpoint = hasInbox ? "/api/admin/process-inbox" : "/api/admin/process";
  const selectedMode = importMode.value === "append" ? "append" : "replace";
  const payload = hasInbox
    ? { mode: selectedMode }
    : { files: stagedFiles.map((f) => f.filename), mode: selectedMode };

  try {
    const res = await apiFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const initData = await res.json();
    if (!res.ok) throw new Error(initData.error || "Falha ao iniciar atualização.");

    pollInterval = setInterval(async () => {
      try {
        const pRes = await apiFetch("/api/admin/progress");
        const pData = await pRes.json();
        const pct = Math.min(100, Math.round((pData.progress || 0) * 100));
        progressBar.style.width = `${pct}%`;
        progressLabel.textContent = pData.message || "Processando...";

        if (pData.error) {
          clearInterval(pollInterval);
          pollInterval = null;
          progressSection.hidden = true;
          applyUpdateBtn.disabled = false;
          modalCloseBtn.disabled = false;
          setAlertBox(modalAlert, "error", pData.error);
        } else if (!pData.running && pct >= 100) {
          clearInterval(pollInterval);
          pollInterval = null;
          progressSection.hidden = true;
          applyUpdateBtn.disabled = false;
          modalCloseBtn.disabled = false;
          stagedFiles = [];
          importMode.value = "replace";
          renderStagedList();
          setAlertBox(modalAlert, "success", "Tabelas atualizadas com sucesso! A base já está ativa.");
          refreshStatus();
          loadUpdateHistory();
        }
      } catch {
        // Ignora erro transitório
      }
    }, 600);
  } catch (err) {
    progressSection.hidden = true;
    applyUpdateBtn.disabled = false;
    modalCloseBtn.disabled = false;
    setAlertBox(modalAlert, "error", err.message);
  }
});

// ==================== Modal Gerenciar Usuários ====================
function openUsersModal() {
  usersModal.classList.add("open");
  usersModal.setAttribute("aria-hidden", "false");
  usersModalAlert.hidden = true;
  loadUsersList();
}

function closeUsersModal() {
  usersModal.classList.remove("open");
  usersModal.setAttribute("aria-hidden", "true");
}

usersBtn.addEventListener("click", openUsersModal);
closeUsersModalBtn.addEventListener("click", closeUsersModal);
usersModalCloseBtn.addEventListener("click", closeUsersModal);
usersModal.addEventListener("click", (e) => {
  if (e.target === usersModal) closeUsersModal();
});

async function loadUsersList() {
  try {
    const res = await apiFetch("/api/admin/users");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Erro ao carregar usuários.");

    const users = data.users || [];
    if (!users.length) {
      usersTableBody.innerHTML = `<tr><td colspan="6" class="px-3 py-5 text-center text-slate-400">Nenhum usuário cadastrado.</td></tr>`;
      return;
    }

    usersTableBody.innerHTML = users
      .map((u) => {
        const isSelf = currentUser && u.id === currentUser.id;
        const nextRole = u.role === "admin" ? "user" : "admin";
        const nextRoleLabel = u.role === "admin" ? "Tornar Usuário" : "Tornar Admin";
        const roleCls = u.role === "admin" ? "bg-blue-100 text-blue-700" : "bg-slate-200 text-slate-700";
        const statusCls = u.active ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800";

        return `
          <tr class="hover:bg-slate-50">
            <td class="px-3 py-2.5"><strong class="text-slate-900">${htmlEscape(u.username)}</strong>${isSelf ? ' <span class="text-slate-400">(você)</span>' : ""}</td>
            <td class="px-3 py-2.5 text-slate-700">${htmlEscape(u.full_name || "—")}</td>
            <td class="px-3 py-2.5"><span class="rounded-full px-2 py-0.5 text-[11px] font-bold ${roleCls}">${u.role === "admin" ? "Admin" : "Usuário"}</span></td>
            <td class="px-3 py-2.5"><span class="rounded-full px-2 py-0.5 text-[11px] font-bold ${statusCls}">${u.active ? "Ativo" : "Inativo"}</span></td>
            <td class="px-3 py-2.5 text-slate-500">${htmlEscape(u.last_login || "Nunca")}</td>
            <td class="px-3 py-2.5">
              <div class="flex flex-wrap gap-1.5">
                ${!isSelf ? `<button type="button" data-action="role" data-id="${u.id}" data-role="${nextRole}" class="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer">${nextRoleLabel}</button>` : ""}
                ${!isSelf ? `<button type="button" data-action="toggle" data-id="${u.id}" data-active="${u.active ? "0" : "1"}" class="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer">${u.active ? "Desativar" : "Ativar"}</button>` : ""}
                <button type="button" data-action="reset-pass" data-id="${u.id}" data-username="${htmlEscape(u.username)}" class="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer">🔑 Senha</button>
                ${!isSelf ? `<button type="button" data-action="delete" data-id="${u.id}" data-username="${htmlEscape(u.username)}" class="rounded-md border border-red-200 bg-white px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 cursor-pointer">Excluir</button>` : ""}
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    usersTableBody.querySelectorAll("button[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => handleUserAction(btn.dataset));
    });
  } catch (err) {
    setAlertBox(usersModalAlert, "error", err.message);
  }
}

async function handleUserAction(dataset) {
  usersModalAlert.hidden = true;
  const id = Number(dataset.id);
  const action = dataset.action;

  try {
    if (action === "role") {
      const res = await apiFetch("/api/admin/users/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, role: dataset.role }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erro ao alterar perfil.");
      setAlertBox(usersModalAlert, "success", "Perfil atualizado com sucesso.");
      loadUsersList();
    } else if (action === "toggle") {
      const active = dataset.active === "1";
      const res = await apiFetch("/api/admin/users/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, active }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erro ao alterar status.");
      setAlertBox(usersModalAlert, "success", active ? "Usuário ativado." : "Usuário desativado e sessões encerradas.");
      loadUsersList();
    } else if (action === "reset-pass") {
      const newPassword = window.prompt(`Digite a nova senha para "${dataset.username}" (mínimo 6 caracteres):`);
      if (newPassword === null) return;
      if (newPassword.length < 6) {
        setAlertBox(usersModalAlert, "error", "A senha deve ter no mínimo 6 caracteres.");
        return;
      }
      const res = await apiFetch("/api/admin/users/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, new_password: newPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erro ao redefinir senha.");
      setAlertBox(usersModalAlert, "success", `Senha de "${dataset.username}" redefinida com sucesso.`);
      loadUsersList();
    } else if (action === "delete") {
      if (!window.confirm(`Tem certeza que deseja excluir o usuário "${dataset.username}"?`)) return;
      const res = await apiFetch("/api/admin/users/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erro ao excluir usuário.");
      setAlertBox(usersModalAlert, "success", `Usuário "${dataset.username}" excluído.`);
      loadUsersList();
    }
  } catch (err) {
    setAlertBox(usersModalAlert, "error", err.message);
  }
}

createUserForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  usersModalAlert.hidden = true;
  const username = document.querySelector("#newUsername").value.trim();
  const full_name = document.querySelector("#newFullName").value.trim();
  const role = document.querySelector("#newUserRole").value;
  const password = document.querySelector("#newUserPassword").value;

  try {
    const res = await apiFetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, full_name, role, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Erro ao criar usuário.");
    createUserForm.reset();
    setAlertBox(usersModalAlert, "success", `Usuário "${data.user.username}" criado com sucesso!`);
    loadUsersList();
  } catch (err) {
    setAlertBox(usersModalAlert, "error", err.message);
  }
});

// ==================== Modal Alterar Senha ====================
function openPasswordModal() {
  changePasswordForm.reset();
  passwordModalAlert.hidden = true;
  passwordModal.classList.add("open");
  passwordModal.setAttribute("aria-hidden", "false");
  document.querySelector("#currentPassword").focus();
}

function closePasswordModal() {
  passwordModal.classList.remove("open");
  passwordModal.setAttribute("aria-hidden", "true");
}

passwordBtn.addEventListener("click", openPasswordModal);
bannerChangePassBtn.addEventListener("click", openPasswordModal);
closePasswordModalBtn.addEventListener("click", closePasswordModal);
passwordModalCloseBtn.addEventListener("click", closePasswordModal);
passwordModal.addEventListener("click", (e) => {
  if (e.target === passwordModal) closePasswordModal();
});

changePasswordForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  passwordModalAlert.hidden = true;
  const current_password = document.querySelector("#currentPassword").value;
  const new_password = document.querySelector("#newPassword").value;
  const confirm_password = document.querySelector("#confirmPassword").value;

  if (new_password !== confirm_password) {
    setAlertBox(passwordModalAlert, "error", "A confirmação da nova senha não confere.");
    return;
  }

  try {
    const res = await apiFetch("/api/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password, new_password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Erro ao alterar senha.");
    mustChangeBanner.hidden = true;
    if (currentUser) currentUser.must_change_password = false;
    setAlertBox(passwordModalAlert, "success", "Senha alterada com sucesso!");
    changePasswordForm.reset();
    setTimeout(closePasswordModal, 1200);
  } catch (err) {
    setAlertBox(passwordModalAlert, "error", err.message);
  }
});

// Inicialização
loadCurrentUser();
refreshStatus();
searchInput.focus();
