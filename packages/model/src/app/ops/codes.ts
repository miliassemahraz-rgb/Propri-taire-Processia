import type { AppElement } from '../schema/element.js';
import type { AppElementKind } from '../schema/kinds.js';

/** Préfixe et largeur des codes (« ENT-01 », « WFL-02 »...), uniques par mission. */
const APP_CODE_FORMAT: Record<AppElementKind, { prefix: string; width: number }> = {
  app_entity: { prefix: 'ENT', width: 2 },
  app_role: { prefix: 'ROL', width: 2 },
  app_screen: { prefix: 'SCR', width: 2 },
  app_workflow: { prefix: 'WFL', width: 2 },
  app_rule: { prefix: 'RUL', width: 2 },
  app_permission: { prefix: 'PRM', width: 3 },
  app_notification: { prefix: 'NTF', width: 2 },
  app_document_type: { prefix: 'DOC', width: 2 },
  app_indicator: { prefix: 'KPI', width: 2 },
  app_exception: { prefix: 'EXC', width: 2 },
  app_retention: { prefix: 'RET', width: 2 },
  app_branding: { prefix: 'BRD', width: 2 },
};

/** Prochain code libre pour `element`, compte tenu des codes déjà pris. */
export function nextAppCode(element: AppElement, taken: ReadonlySet<string>): string {
  const { prefix, width } = APP_CODE_FORMAT[element.kind];
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  let n = 0;
  for (const c of taken) {
    const m = re.exec(c);
    if (m) n = Math.max(n, Number(m[1]));
  }
  let code: string;
  do {
    n += 1;
    code = `${prefix}-${String(n).padStart(width, '0')}`;
  } while (taken.has(code));
  return code;
}
