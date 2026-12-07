export const ATTACHMENT_DEPARTMENTS = ['기획', '교무', '입학', '학생', '산학', '행정', '기타'] as const;

export function attachmentDepartment(file: { name: string; department?: string }): string {
  if (file.department && ATTACHMENT_DEPARTMENTS.some((name) => name === file.department)) return file.department;
  return /[[［]\s*(기획|교무|입학|학생|산학|행정)/.exec(file.name)?.[1] ?? '기타';
}
