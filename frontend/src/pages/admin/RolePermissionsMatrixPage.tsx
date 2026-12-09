import { PageHeader } from '../../layout/AppShell';
import { RolePermissionsMatrix } from './RolePermissionsMatrix';

export default function RolePermissionsMatrixPage() {
  return (
    <>
      <PageHeader
        title="Role-wise Permissions Matrix"
        subtitle="Enterprise access control matrix — configure module and action grants across all roles"
        breadcrumbs={[{ label: 'Admin', to: '/admin/roles' }, { label: 'Permissions Matrix' }]}
      />
      <RolePermissionsMatrix />
    </>
  );
}
