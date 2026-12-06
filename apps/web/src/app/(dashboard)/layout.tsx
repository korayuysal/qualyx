import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { SessionProvider } from 'next-auth/react';
import { Sidebar } from '@/components/sidebar';
import { JoinWorkspace } from '@/components/join-workspace';
import { sessionIdentity } from '@/lib/api-auth';
import { listAccessibleWorkspaces, pageWorkspace } from '@/lib/workspace';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();

  if (!session) {
    redirect('/login');
  }

  const access = await pageWorkspace();
  if (!access) {
    return (
      <SessionProvider session={session}>
        <div className="flex min-h-screen items-center justify-center px-4">
          <div className="w-full max-w-sm space-y-4">
            <h1 className="text-xl font-semibold">You are not in a workspace yet</h1>
            <p className="text-sm text-gray-400">Ask a workspace admin for an invite code and enter it here.</p>
            <JoinWorkspace />
          </div>
        </div>
      </SessionProvider>
    );
  }
  const { workspaces } = await listAccessibleWorkspaces(await sessionIdentity());

  return (
    <SessionProvider session={session}>
      <div className="flex h-screen overflow-hidden">
        <Sidebar
          current={{ ...access.workspace, role: access.role }}
          workspaces={workspaces.map((w) => ({ id: w.id, name: w.name, role: w.role }))}
        />
        <main className="flex-1 overflow-y-auto p-6">{children}</main>
      </div>
    </SessionProvider>
  );
}
