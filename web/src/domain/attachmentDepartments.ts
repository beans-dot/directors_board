export const ATTACHMENT_DEPARTMENTS = ['기획', '교무', '입학', '학생', '산학', '행정', '기타'] as const;

export function isAttachmentDepartment(name: string): boolean {
  return ATTACHMENT_DEPARTMENTS.some((department) => department === name);
}

export function attachmentDepartmentLabel(department: string): string {
  return department === '기타' ? department : `${department}처`;
}

export function attachmentDepartment(file: { name: string; department?: string }): string {
  if (file.department && isAttachmentDepartment(file.department)) return file.department;
  return /[[［]\s*(기획|교무|입학|학생|산학|행정)/.exec(file.name)?.[1] ?? '기타';
}
