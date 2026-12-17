import { t, type MessageKey } from '@processia/i18n';
import type {
  MockupBranding,
  MockupFieldInput,
  MockupRoleInput,
  MockupScreenContent,
  MockupScreenInput,
} from '@processia/model';

/**
 * Rendu HTML d'une maquette (WP-30, ADR 0048). Fonction pure : le même écran, la même charte et le
 * même contenu donnent le même document, sans script ni ressource externe. L'interactivité tient
 * en CSS (choix du rôle, ouverture d'une ligne, confirmation d'un enregistrement, filtre des
 * tâches) et le document porte sa propre politique CSP (`default-src 'none'`, style en ligne
 * seulement) : affiché dans un cadre `sandbox` sans `allow-scripts`, rien ne peut s'y exécuter.
 * Tout texte venu du modèle ou de l'IA est échappé.
 */

/** Change à chaque modification du rendu : invalide les maquettes déjà produites. */
export const MOCKUP_RENDER_VERSION = '1';

export interface RenderMockupInput {
  branding: MockupBranding;
  screen: MockupScreenInput;
  content: MockupScreenContent;
}

const tr = (key: string, values?: Record<string, string | number>): string =>
  t(`mockup.${key}` as MessageKey, values);

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
const esc = escapeHtml;

// ------------------------------------------------------------------ couleurs et contrastes

function parseHex(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  const v = Number.parseInt(m?.[1] ?? '000000', 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** Rapport de contraste WCAG entre deux couleurs `#rrggbb`. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
function mix(a: string, b: string, weight: number): string {
  const [x, y] = [parseHex(a), parseHex(b)];
  const out = x.map((c, i) => Math.round(c * (1 - weight) + (y[i] as number) * weight));
  return `#${out.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}
const AA = 4.5;

/** Couleurs du document : la charte, corrigée là où le contraste AA ne serait pas tenu. */
export function mockupPalette(branding: MockupBranding): Record<string, string> {
  const c = branding.colors;
  const bg = c.background;
  const text =
    contrastRatio(c.text, bg) >= AA ? c.text : luminance(bg) > 0.5 ? '#1a1a1a' : '#ffffff';
  let muted = mix(text, bg, 0.3);
  if (contrastRatio(muted, bg) < AA) muted = text;
  const primary = c.primary;
  let onPrimary = c.onPrimary;
  if (contrastRatio(primary, onPrimary) < AA) {
    onPrimary =
      contrastRatio(primary, '#ffffff') >= contrastRatio(primary, '#000000')
        ? '#ffffff'
        : '#000000';
  }
  let accent = c.accent;
  if (contrastRatio(accent, bg) < AA) accent = primary;
  if (contrastRatio(accent, bg) < AA) accent = text;
  const surface = mix(bg, text, 0.05);
  const border = mix(bg, text, 0.55);
  return { bg, text, muted, primary, onPrimary, accent, surface, border };
}

// ------------------------------------------------------------------ styles

function styles(p: Record<string, string>): string {
  return `
*{box-sizing:border-box}
html{font-size:100%}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.45;background:${p['bg']};color:${p['text']}}
.bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;padding:.6rem 1rem;background:${p['primary']};color:${p['onPrimary']}}
.brand{font-weight:700;font-size:1.05rem}
.tag{border:1px solid ${p['onPrimary']};border-radius:999px;padding:.1rem .6rem;font-size:.8rem}
main{max-width:70rem;margin:0 auto;padding:1rem}
h1{font-size:1.4rem;margin:.2rem 0 .4rem}
h2{font-size:1.1rem;margin:1rem 0 .4rem}
.intro,.muted{color:${p['muted']}}
.note{margin:.6rem 0;padding:.5rem .75rem;border-left:4px solid ${p['accent']};background:${p['surface']};font-size:.9rem}
.sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;padding:0}
.rs{position:absolute;opacity:0;width:1px;height:1px}
.roles{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;margin:.6rem 0}
.roles .lead{font-weight:600;margin-right:.3rem}
.pill{display:inline-block;border:2px solid ${p['border']};border-radius:999px;padding:.25rem .8rem;cursor:pointer;background:${p['bg']}}
.rs:checked+.pill,.rs:checked+label.pill{border-color:${p['primary']};background:${p['primary']};color:${p['onPrimary']}}
.rs:focus-visible+.pill{outline:3px solid ${p['accent']};outline-offset:2px}
.view{display:none}
.stage:has(.r0:checked) .v0,.stage:has(.r1:checked) .v1,.stage:has(.r2:checked) .v2,.stage:has(.r3:checked) .v3,.stage:has(.r4:checked) .v4,.stage:has(.r5:checked) .v5,.stage:has(.r6:checked) .v6,.stage:has(.r7:checked) .v7{display:block}
.stage.single .view{display:block}
@supports not selector(:has(*)){.view{display:block;margin-bottom:1.5rem}}
.toolbar{display:flex;flex-wrap:wrap;gap:.5rem;align-items:flex-end;margin:.6rem 0}
.field{display:flex;flex-direction:column;gap:.2rem;min-width:0}
.field label,.field .lab{font-weight:600;font-size:.9rem}
input[type=text],input[type=search],input[type=date],select{font:inherit;padding:.4rem .5rem;border:1px solid ${p['border']};border-radius:.3rem;background:${p['bg']};color:${p['text']};min-width:0;max-width:100%}
input[readonly]{background:${p['surface']}}
input:focus-visible,select:focus-visible{outline:3px solid ${p['accent']};outline-offset:1px}
input:required:invalid:not(:placeholder-shown){border-color:#a40000}
.btn{display:inline-block;font:inherit;padding:.45rem .9rem;border:2px solid ${p['primary']};border-radius:.3rem;background:${p['bg']};color:${p['primary']};cursor:pointer}
.btn.primary{background:${p['primary']};color:${p['onPrimary']}}
.tg{position:absolute;opacity:0;width:1px;height:1px}
.tg:focus-visible+.btn{outline:3px solid ${p['accent']};outline-offset:2px}
.toast{display:none;margin:.6rem 0;padding:.5rem .75rem;border:1px solid ${p['accent']};background:${p['surface']}}
.tg:checked~.toast,.view:has(.tg:checked) .toast.gen{display:block}
.scroll{overflow-x:auto;max-width:100%}
table{border-collapse:collapse;width:100%;min-width:32rem}
caption{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
th,td{text-align:left;padding:.45rem .6rem;border-bottom:1px solid ${p['border']};vertical-align:top}
thead th{background:${p['surface']}}
.detail{display:none;margin:.6rem 0;padding:.75rem;border:1px solid ${p['border']};border-radius:.4rem;background:${p['surface']}}
.rowpick{position:absolute;opacity:0;width:1px;height:1px}
.view:has(.d0:checked) .dp0,.view:has(.d1:checked) .dp1,.view:has(.d2:checked) .dp2,.view:has(.d3:checked) .dp3{display:block}
.rowpick:focus-visible+label{outline:3px solid ${p['accent']};outline-offset:2px}
dl{display:grid;grid-template-columns:minmax(8rem,14rem) 1fr;gap:.3rem .8rem;margin:.4rem 0}
dt{font-weight:600}dd{margin:0;overflow-wrap:anywhere}
.form{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:.8rem;margin:.6rem 0}
.badge{display:inline-block;border:1px solid ${p['border']};border-radius:.3rem;padding:.05rem .5rem;font-size:.85rem;background:${p['bg']}}
.late{font-weight:700}
.view:has(.flt-late:checked) .is-ok{display:none}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(14rem,1fr));gap:.8rem;margin:.6rem 0;padding:0;list-style:none}
.card{border:1px solid ${p['border']};border-radius:.5rem;padding:.8rem;background:${p['surface']}}
.value{font-size:1.8rem;font-weight:700}
.state-ok,.state-warning,.state-critical{display:inline-block;margin-top:.3rem;padding:.05rem .5rem;border-radius:.3rem;border:2px solid ${p['border']};font-size:.85rem;font-weight:600}
.state-warning{border-style:dashed}.state-critical{border-style:double;border-width:4px}
.steps{display:flex;flex-wrap:wrap;gap:.4rem;padding:0;list-style:none;margin:.4rem 0}
@media (max-width:30rem){dl{grid-template-columns:1fr}main{padding:.6rem}}
`;
}

// ------------------------------------------------------------------ éléments communs

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

interface View {
  index: number;
  role: MockupRoleInput | null;
}

/** Une vue par rôle de l'écran ; sans rôle, une vue générique. */
function viewsOf(screen: MockupScreenInput): View[] {
  const roles = screen.roles.slice(0, 8);
  return roles.length === 0
    ? [{ index: 0, role: null }]
    : roles.map((role, index) => ({ index, role }));
}

const can = (role: MockupRoleInput | null, action: string): boolean =>
  role === null ? true : role.actions.includes(action as MockupRoleInput['actions'][number]);

function visibleFields(
  screen: MockupScreenInput,
  role: MockupRoleInput | null,
): MockupFieldInput[] {
  const hidden = new Set(role?.hiddenFieldKeys ?? []);
  return (screen.entity?.fields ?? []).filter((f) => !hidden.has(f.key));
}

function cell(row: Record<string, string> | undefined, key: string): string {
  const value = row?.[key];
  return value === undefined || value === '' ? '—' : value;
}

const idOf = (view: View, part: string): string => `${part}-${view.index}`;

/** Début d'un bouton à bascule : la case (sans script) et l'étiquette ; l'appelant ferme `</label>`. */
function toggleStart(id: string, primary = true): string {
  return `<input type="checkbox" class="tg" id="${id}"><label class="btn${primary ? ' primary' : ''}" for="${id}">`;
}

// ------------------------------------------------------------------ vues par type d'écran

function listView(screen: MockupScreenInput, content: MockupScreenContent, view: View): string {
  const fields = visibleFields(screen, view.role).slice(0, 6);
  const rows = content.rows.slice(0, 4);
  const entity = screen.entity?.label ?? screen.label;
  const actions = content.actions.filter(
    (a) => !a.primary || can(view.role, 'create') || screen.entity === undefined,
  );
  const search = `<div class="field"><label for="${idOf(view, 'q')}">${esc(tr('search'))}</label><input type="search" id="${idOf(view, 'q')}" placeholder="${esc(tr('searchHint', { entity }))}"></div>`;
  const buttons = actions
    .map((a, i) => {
      const id = idOf(view, `act${i}`);
      return `<span>${toggleStart(id, a.primary)}${esc(a.label)}</label></span>`;
    })
    .join('');
  const header = fields.map((f) => `<th scope="col">${esc(f.label)}</th>`).join('');
  const body =
    rows.length === 0
      ? ''
      : rows
          .map(
            (row, i) =>
              `<tr>${fields
                .map((f, j) =>
                  j === 0
                    ? `<th scope="row">${esc(cell(row, f.key))}</th>`
                    : `<td>${esc(cell(row, f.key))}</td>`,
                )
                .join(
                  '',
                )}<td><input type="radio" class="rowpick d${i}" name="${idOf(view, 'row')}" id="${idOf(view, `row${i}`)}"><label class="btn" for="${idOf(view, `row${i}`)}">${esc(tr('open'))}<span class="sr"> ${esc(cell(row, fields[0]?.key ?? ''))}</span></label></td></tr>`,
          )
          .join('');
  const details = rows
    .map(
      (row, i) =>
        `<section class="detail dp${i}" aria-label="${esc(tr('detailOf', { entity }))}"><dl>${visibleFields(
          screen,
          view.role,
        )
          .map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(cell(row, f.key))}</dd>`)
          .join('')}</dl></section>`,
    )
    .join('');
  const empty = rows.length === 0 ? `<p class="note">${esc(content.emptyMessage)}</p>` : '';
  return `<div class="toolbar">${search}${buttons}</div>
<p class="toast gen" role="status">${esc(tr('actionSimulated'))}</p>
<div class="scroll" role="region" aria-label="${esc(tr('listCaption', { entity }))}" tabindex="0"><table><caption>${esc(tr('listCaption', { entity }))}</caption><thead><tr>${header}<th scope="col">${esc(tr('actions'))}</th></tr></thead><tbody>${body}</tbody></table></div>${empty}${details}`;
}

function detailView(screen: MockupScreenInput, content: MockupScreenContent, view: View): string {
  const row = content.rows[0];
  const fields = visibleFields(screen, view.role);
  const wf = screen.workflow;
  const initial = wf?.states.find((s) => s.key === wf.states[0]?.key);
  const roleLabel = view.role?.label;
  const transitions =
    wf === undefined
      ? []
      : wf.transitions.filter(
          (x) =>
            x.from === (initial?.key ?? '') &&
            (roleLabel === undefined || x.roles.includes(roleLabel)),
        );
  const dl = `<dl>${fields
    .map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(cell(row, f.key))}</dd>`)
    .join('')}</dl>`;
  const state =
    initial === undefined
      ? ''
      : `<p>${esc(tr('state'))} : <span class="badge">${esc(initial.label)}</span></p>`;
  const actions = transitions
    .map((x, i) => {
      const id = idOf(view, `tr${i}`);
      const to = wf?.states.find((s) => s.key === x.to)?.label ?? x.to;
      return `<span>${toggleStart(id)}${esc(x.label)}</label><span class="toast" role="status">${esc(tr('transitionSimulated', { state: to }))}</span></span>`;
    })
    .join('');
  const none =
    wf !== undefined && transitions.length === 0
      ? `<p class="muted">${esc(tr('noTransition'))}</p>`
      : '';
  return `<h2>${esc(screen.entity?.label ?? screen.label)}</h2>${state}${dl}<h2>${esc(tr('actions'))}</h2><div class="toolbar">${actions}</div>${none}`;
}

function inputFor(f: MockupFieldInput, id: string, readonly: boolean, value: string): string {
  const req = f.required ? ' required' : '';
  const ro = readonly ? ' readonly' : '';
  const v = value === '—' ? '' : value;
  switch (f.type) {
    case 'enum': {
      const options = (f.enumValues ?? [])
        .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
        .join('');
      return `<select id="${id}"${req}${readonly ? ' disabled' : ''}><option value="">${esc(tr('choose'))}</option>${options}</select>`;
    }
    case 'reference':
      return `<select id="${id}"${req}${readonly ? ' disabled' : ''}><option value="">${esc(tr('choose'))}</option>${v === '' ? '' : `<option>${esc(v)}</option>`}</select>`;
    case 'date':
      return `<input type="date" id="${id}"${req}${ro}>`;
    case 'document':
      return `<input type="text" id="${id}"${req} readonly placeholder="${esc(tr('documentHint'))}">`;
    case 'number':
    case 'amount':
      return `<input type="text" inputmode="decimal" id="${id}"${req}${ro} value="${esc(v)}" placeholder=" ">`;
    default:
      return `<input type="text" id="${id}"${req}${ro} value="${esc(v)}" placeholder=" ">`;
  }
}

function formView(screen: MockupScreenInput, content: MockupScreenContent, view: View): string {
  const editable = can(view.role, 'create') || can(view.role, 'update');
  const readonlyKeys = new Set(view.role?.readonlyFieldKeys ?? []);
  const fields = visibleFields(screen, view.role);
  const controls = fields
    .map((f, i) => {
      const id = idOf(view, `f${i}`);
      const readonly = !editable || f.mode === 'readonly' || readonlyKeys.has(f.key);
      const suffix = f.required ? ` <span class="muted">(${esc(tr('required'))})</span>` : '';
      return `<div class="field"><label for="${id}">${esc(f.label)}${suffix}</label>${inputFor(f, id, readonly, content.rows[0]?.[f.key] ?? '')}</div>`;
    })
    .join('');
  const save = editable
    ? `<div class="toolbar"><span>${toggleStart(idOf(view, 'save'))}${esc(tr('save'))}</label></span></div><p class="toast gen" role="status">${esc(tr('saveSimulated'))}</p>`
    : `<p class="note">${esc(tr('readOnlyRole'))}</p>`;
  return `<div class="form">${controls}</div>${save}`;
}

function tasksView(screen: MockupScreenInput, content: MockupScreenContent, view: View): string {
  const wf = screen.workflow;
  const withTask = (wf?.states ?? []).filter(
    (s) =>
      s.task !== undefined &&
      (view.role === null ||
        s.task.assignees.length === 0 ||
        s.task.assignees.includes(view.role.label)),
  );
  const primary = screen.entity?.fields[0]?.key ?? Object.keys(content.rows[0] ?? {})[0] ?? '';
  const rows = content.rows.slice(0, 4);
  const name = idOf(view, 'flt');
  const lines = (rows.length === 0 ? [] : rows).map((row, i) => {
    const state = withTask[i % Math.max(withTask.length, 1)];
    const late = i % 3 === 1;
    return `<tr class="${late ? 'is-late' : 'is-ok'}"><th scope="row">${esc(cell(row, primary))}</th><td>${esc(state?.task?.label ?? '—')}</td><td>${esc(state?.label ?? '—')}</td><td>${late ? `<span class="late">${esc(tr('late'))}</span>` : esc(tr('onTime'))}</td></tr>`;
  });
  const empty = lines.length === 0 ? `<p class="note">${esc(content.emptyMessage)}</p>` : '';
  return `<div class="toolbar" role="group" aria-label="${esc(tr('filter'))}"><input type="radio" class="rs f-all" name="${name}" id="${idOf(view, 'all')}" checked><label class="pill" for="${idOf(view, 'all')}">${esc(tr('all'))}</label><input type="radio" class="rs flt-late" name="${name}" id="${idOf(view, 'late')}"><label class="pill" for="${idOf(view, 'late')}">${esc(tr('lateOnly'))}</label></div>
<div class="scroll" role="region" aria-label="${esc(tr('tasksCaption'))}" tabindex="0"><table><caption>${esc(tr('tasksCaption'))}</caption><thead><tr><th scope="col">${esc(tr('case'))}</th><th scope="col">${esc(tr('task'))}</th><th scope="col">${esc(tr('state'))}</th><th scope="col">${esc(tr('due'))}</th></tr></thead><tbody>${lines.join('')}</tbody></table></div>${empty}`;
}

function dashboardView(screen: MockupScreenInput, view: View): string {
  const cards = (screen.indicators ?? [])
    .map((k, i) => {
      const unit = tr(`unit.${k.unit}`);
      const critical = k.critical ?? (k.warning === undefined ? 10 : k.warning * 2);
      const warning = k.warning ?? critical / 2;
      const value = [
        Math.round(warning * 0.4),
        Math.round(warning * 1.2),
        Math.round(critical * 1.1),
      ][i % 3] as number;
      const state = value >= critical ? 'critical' : value >= warning ? 'warning' : 'ok';
      return `<li class="card"><h2 class="h">${esc(k.label)}</h2><p class="value">${value} <span class="muted">${esc(unit)}</span></p><span class="state-${state}">${esc(tr(`gauge.${state}`))}</span></li>`;
    })
    .join('');
  return `<ul class="cards" aria-label="${esc(view.role?.label ?? screen.label)}">${cards}</ul>`;
}

// ------------------------------------------------------------------ document

export function renderMockupHtml(input: RenderMockupInput): string {
  const { branding, screen, content } = input;
  const palette = mockupPalette(branding);
  const views = viewsOf(screen);
  const roleBar =
    views.length > 1
      ? `<div class="roles" role="radiogroup" aria-label="${esc(tr('viewAs'))}"><span class="lead">${esc(tr('viewAs'))}</span>${views
          .map(
            (v) =>
              `<input type="radio" class="rs r${v.index}" name="role" id="role-${v.index}"${v.index === 0 ? ' checked' : ''}><label class="pill" for="role-${v.index}">${esc(v.role?.label ?? '')}</label>`,
          )
          .join('')}</div>`
      : views[0]?.role === undefined || views[0].role === null
        ? ''
        : `<p class="muted">${esc(tr('viewAsOne', { role: views[0].role.label }))}</p>`;
  const body = views
    .map((view) => {
      let inner: string;
      switch (screen.type) {
        case 'list':
          inner = listView(screen, content, view);
          break;
        case 'detail':
          inner = detailView(screen, content, view);
          break;
        case 'form':
          inner = formView(screen, content, view);
          break;
        case 'tasks':
          inner = tasksView(screen, content, view);
          break;
        default:
          inner = dashboardView(screen, view);
      }
      const heading = views.length > 1 ? `<h2>${esc(view.role?.label ?? '')}</h2>` : '';
      return `<section class="view v${view.index}" aria-label="${esc(view.role?.label ?? screen.label)}">${heading}${inner}</section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(`${branding.appName} : ${screen.label}`)}</title>
<style>${styles(palette)}</style>
</head>
<body>
<header class="bar"><span class="brand">${esc(branding.appName)}</span><span class="tag">${esc(tr('badge'))}</span></header>
<main>
<h1>${esc(screen.label)}</h1>
<p class="intro">${esc(content.intro)}</p>
<p class="note">${esc(tr('notice'))}</p>
<div class="stage${views.length > 1 ? '' : ' single'}">
${roleBar}
${body}
</div>
</main>
</body>
</html>
`;
}

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'link',
  'base',
  'form',
]);
const URL_ATTRIBUTES = new Set(['src', 'href', 'action', 'formaction', 'xlink:href', 'poster']);
const EXTERNAL_URL = /^\s*(https?:|\/\/)/i;

/** Une balise ouvrante ou fermante : nom, puis attributs (valeur entre guillemets ou nue). */
const TAG =
  /<\/?([a-zA-Z][^\s/>]*)((?:\s+[^\s=/>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*\/?>/g;
const ATTRIBUTE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

/**
 * Garde-fou avant stockage et affichage : le document ne doit contenir aucun script, gestionnaire
 * d'événement, adresse externe, cadre ni formulaire actif. Le balisage est analysé balise par
 * balise : un texte ou une valeur d'attribut qui ressemble à du code (`value="Accès onglet=Profil"`)
 * n'est pas un problème. Renvoie les problèmes trouvés.
 */
export function mockupHtmlProblems(html: string): string[] {
  const found = new Set<string>();
  // Un `<` non échappé qui ne forme pas une balise reconnue (balise tronquée, attribut mal formé)
  // est écarté : le moteur n'en produit jamais.
  for (const match of html.matchAll(TAG)) {
    const name = (match[1] ?? '').toLowerCase();
    if (FORBIDDEN_TAGS.has(name))
      found.add(name === 'script' ? 'balise script' : 'balise interdite');
    for (const attr of (match[2] ?? '').matchAll(ATTRIBUTE)) {
      const key = (attr[1] ?? '').toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      if (/^on/i.test(key)) found.add('gestionnaire d’événement');
      if (/^\s*javascript:/i.test(value) && (URL_ATTRIBUTES.has(key) || key === 'style')) {
        found.add('adresse javascript:');
      }
      if (URL_ATTRIBUTES.has(key) && EXTERNAL_URL.test(value)) found.add('adresse externe');
      if (key === 'style') cssProblems(value, found);
    }
  }
  const rest = html.replace(TAG, '').replace(/<!doctype html>/i, '');
  if (/<\s*script/i.test(rest)) found.add('balise script');
  if (/<\s*[a-zA-Z/!?]/.test(rest)) found.add('balisage invalide');
  for (const block of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    cssProblems(block[1] ?? '', found);
  }
  if (!html.includes(`content="${esc(CSP)}"`)) found.add('politique CSP absente');
  return [...found];
}

function cssProblems(css: string, found: Set<string>): void {
  if (/url\(\s*["']?\s*(https?:|\/\/)/i.test(css)) found.add('ressource CSS externe');
  if (/@import/i.test(css)) found.add('import CSS');
}
