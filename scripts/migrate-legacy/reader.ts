import { MongoClient, type Document } from 'mongodb';
import type { LegacyData } from './types';

const id = (v: unknown): string => String(v);
const optId = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

// Projections list the fields to read. Nickname, phone, addresses, birth date and photo are not
// in them, so they never leave MongoDB.
const USER_FIELDS = { fullName: 1, email: 1, employeeId: 1, password: 1, emailVerified: 1, accountStatus: 1, role: 1, designationId: 1, serviceId: 1, departmentId: 1 };

/** Reads the collections the people-and-org migration needs. Collection names follow the Prisma models. */
export const readLegacy = async (url: string): Promise<LegacyData> => {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  try {
    const db = client.db(); // the database named in the URL
    const all = (name: string, projection?: Document) => db.collection(name).find({}, projection ? { projection } : {}).toArray();
    const [users, departments, services, teams, userTeams, designations, permissions, profiles] = await Promise.all([
      all('User', USER_FIELDS),
      all('Department'),
      all('Services'),
      all('Team'),
      all('UserTeam'),
      all('Designations'),
      all('Permissions'),
      all('Profile'),
    ]);
    return {
      users: users.map((u) => ({
        _id: id(u._id),
        employeeId: String(u.employeeId),
        fullName: String(u.fullName),
        email: String(u.email),
        passwordHash: typeof u.password === 'string' ? u.password : null,
        emailVerified: u.emailVerified instanceof Date ? u.emailVerified : null,
        accountStatus: String(u.accountStatus),
        role: String(u.role),
        designationId: optId(u.designationId),
        serviceId: optId(u.serviceId),
        departmentId: optId(u.departmentId),
      })),
      departments: departments.map((d) => ({ _id: id(d._id), name: String(d.name) })),
      services: services.map((s) => ({
        _id: id(s._id),
        name: String(s.name),
        departmentId: optId(s.departmentId),
        serviceManagerId: optId(s.serviceManagerId),
      })),
      teams: teams.map((t) => ({ _id: id(t._id), name: String(t.name), serviceId: optId(t.serviceId), departmentId: optId(t.departmentId) })),
      userTeams: userTeams.map((u) => ({ _id: id(u._id), userId: id(u.userId), teamId: id(u.teamId), responsibility: String(u.responsibility) })),
      designations: designations.map((d) => ({ _id: id(d._id), name: String(d.name) })),
      permissions: permissions.map((p) => ({
        _id: id(p._id),
        userId: optId(p.userId),
        name: String(p.name),
        isIssueUpdatAllowed: p.isIssueUpdatAllowed === true,
        isIssueCreateAllowed: p.isIssueCreateAllowed === true,
        isMessageCreateAllowed: p.isMessageCreateAllowed === true,
        isMessageTLCheckAllowed: p.isMessageTLCheckAllowed === true,
        isMessageDoneByAllowed: p.isMessageDoneByAllowed === true,
      })),
      profiles: profiles.map((p) => ({ _id: id(p._id), name: String(p.name) })),
    };
  } finally {
    await client.close();
  }
};
