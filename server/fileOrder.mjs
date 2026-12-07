export const DEFAULT_DEPARTMENTS = [
  { id: '기획', name: '기획처' },
  { id: '교무', name: '교무처' },
  { id: '입학', name: '입학홍보처' },
  { id: '산학', name: '산학협력처' },
  { id: '학생', name: '학생취업처' },
  { id: '행정', name: '행정지원처' },
];

export function validDepartmentName(name) {
  return typeof name === 'string' && [...name].length >= 1 && [...name].length <= 60 &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(name) && !/[. ]$/u.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

export function departmentFromName(filename, departments = DEFAULT_DEPARTMENTS) {
  const names = [...departments].sort((a, b) => b.name.length - a.name.length);
  for (const match of filename.normalize('NFC').matchAll(/[[［]\s*([^[［\]］]+)/gu)) {
    const label = match[1];
    const full = names.find(({ name }) => label.startsWith(name));
    if (full) return full.id;
    const legacy = DEFAULT_DEPARTMENTS.find(({ id }) => label.startsWith(id) && names.some((dept) => dept.id === id));
    if (legacy) return legacy.id;
  }
  return '';
}

export function archiveDepartmentNames(departments) {
  const fullNames = new Set(departments.map(({ name }) => name.toLowerCase()));
  return new Map(departments.map(({ id, name }) => {
    const original = DEFAULT_DEPARTMENTS.some((dept) => dept.id === id && dept.name === name);
    return [id, original && !fullNames.has(id) ? id : name];
  }));
}
