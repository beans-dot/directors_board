export const ATTACHMENT_DEPARTMENTS = ['기획', '교무', '입학', '학생', '산학', '행정', '기타'];

export function departmentFromName(name) {
  return /[[［]\s*(기획|교무|입학|학생|산학|행정)/.exec(name)?.[1] || '기타';
}
