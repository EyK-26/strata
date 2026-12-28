import type { Decisions } from '../../../packages/create-strata/src/decisions.ts';

/** A route's handler: a controller method when the routes have one, else written in place. */
export function renderWorkTrackerModels(): string {
	return `import { defineModel, field } from "@getstrata/framework/model";

export class WorkProject extends defineModel({
  table: "work_projects",
  fields: {
    id: field.string(),
    workspace_id: field.number(),
    organization_id: field.string(),
    name: field.string(),
  },
}) {
  static $fillable = ["name"] as const;
  static $timestamps = false;

  tasks() {
    return this.hasMany(() => WorkTask, "project_id");
  }
}

export class WorkTask extends defineModel({
  table: "work_tasks",
  fields: {
    id: field.string(),
    workspace_id: field.number(),
    organization_id: field.string(),
    project_id: field.string(),
    title: field.string(),
    status: field.string(),
  },
}) {
  static $fillable = ["title", "status"] as const;
  static $timestamps = false;

  project() {
    return this.belongsTo(WorkProject, "project_id");
  }
}
`;
}

export function renderWorkTrackerDomain(): string {
	return `import type { ModuleServices } from "@getstrata/framework/application";
import { Policy } from "@getstrata/framework/auth";
import { type Database, DB, type TransactionSession } from "@getstrata/framework/database";
import { ForbiddenError } from "@getstrata/framework/errors";
import { defineDurableListener } from "@getstrata/framework/listeners";
import { WorkProject, WorkTask } from "../models/workTracker.ts";

export class WorkValidationError extends Error {}

export class WorkNotFoundError extends Error {}

export type WorkRole="owner"|"member"|"viewer";

export interface WorkActor { readonly workspaceId:number; readonly userId:number; }

export type WorkPublisher=ModuleServices["outbox"];

function actor(input:WorkActor):WorkActor {
  if (!Number.isSafeInteger(input.workspaceId)||input.workspaceId<1||!Number.isSafeInteger(input.userId)||input.userId<1) {
    throw new TypeError("Established workspace and authenticated user are required.");
  }

  return Object.freeze({workspaceId:input.workspaceId,userId:input.userId});
}

function text(value:unknown):string {
  if (typeof value!=="string"||!value.trim()||value.length>200) {
    throw new WorkValidationError("Expected text between 1 and 200 characters.");
  }

  return value.trim();
}

function sql<Row>(db:Pick<TransactionSession,"execute">,template:string,params:readonly unknown[]=[]):Promise<readonly Row[]> {
  let index=0;

  return db.execute<Row>({text:template.replace(/\\?/g,()=>'$'+(++index)),params});
}

class WorkPolicy extends Policy {
  constructor(private readonly db:Pick<TransactionSession,"execute">){super();}
  private async role(user:WorkActor|undefined,organization:string|undefined):Promise<WorkRole|null>{
    if (!user||!organization) {
      return null;
    }

    const [row]=await sql<{role:WorkRole}>(this.db,"SELECT m.role FROM work_members m JOIN work_organizations o ON o.id=m.organization_id AND o.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.organization_id=? AND m.user_id=?",[user.workspaceId,organization,user.userId]);

    return row?.role??null;
  }
  override async view(user?:WorkActor,organization?:string):Promise<boolean>{return ["owner","member","viewer"].includes(await this.role(user,organization)??"");}
  async manage(user:WorkActor,organization:string):Promise<boolean>{return await this.role(user,organization)==="owner";}
  async mutateTask(user:WorkActor,organization:string):Promise<boolean>{return ["owner","member"].includes(await this.role(user,organization)??"");}
}

async function authorize(db:TransactionSession,action:"view"|"manage"|"mutateTask",user:WorkActor,organization:string):Promise<void>{
  if (!(await new WorkPolicy(db)[action](user,organization))) {
    throw new ForbiddenError("This action is unauthorized.");
  }
}

function projectResource(project: WorkProject) {
  return { id: project.id, workspace_id: project.get("workspace_id"), organization_id: project.get("organization_id"), name: project.get("name") };
}

function taskResource(task: WorkTask) {
  return { id: task.id, workspace_id: task.get("workspace_id"), organization_id: task.get("organization_id"), project_id: task.get("project_id"), title: task.get("title"), status: task.get("status") };
}

/** Same domain service for HTTP, commands and workers; it accepts established identity only. */
export function createWorkTracker(database:Database,publisher:WorkPublisher,identity:WorkActor){
  const principal=actor(identity);

  function transaction<T>(work: (tx: TransactionSession) => Promise<T>): Promise<T> {
    return DB.run(database, () => DB.transaction(work));
  }

  function organizationScope(organizationId: string) {
    return { workspace_id: principal.workspaceId, organization_id: organizationId };
  }

  async function record(tx:TransactionSession,organizationId:string,action:string,entityId:string):Promise<void>{
    const id=crypto.randomUUID();

    await sql(tx,"INSERT INTO work_audit (id,workspace_id,organization_id,actor_id,action,entity_id,created_at) VALUES (?,?,?,?,?,?,?)",[id,principal.workspaceId,organizationId,principal.userId,action,entityId,Date.now()]);
    await publisher.publish(tx,"work.changed",{organizationId,action,entityId,actorId:principal.userId},{workspaceId:principal.workspaceId,id});
  }

  return Object.freeze({
    async organizations(){
      return transaction(tx=>sql<{id:string;name:string}>(tx,"SELECT o.id,o.name FROM work_organizations o JOIN work_members m ON m.organization_id=o.id AND m.workspace_id=o.workspace_id WHERE m.workspace_id=? AND m.user_id=? ORDER BY o.name",[principal.workspaceId,principal.userId]));
    },
    async createOrganization(name:string){
      const title=text(name);

      return transaction(async tx=>{
        const id=crypto.randomUUID();

        await sql(tx,"INSERT INTO work_organizations (id,workspace_id,name) VALUES (?,?,?)",[id,principal.workspaceId,title]);
        await sql(tx,"INSERT INTO work_members (workspace_id,organization_id,user_id,role) VALUES (?,?,?,?)",[principal.workspaceId,id,principal.userId,"owner"]);
        await record(tx,id,"organization.created",id);

        return {id,name:title};
      });
    },
    async addMember(organizationId:string,userId:number,role:Exclude<WorkRole,"owner">){
      if (!Number.isSafeInteger(userId)||userId<1||!["member","viewer"].includes(role)) {
        throw new WorkValidationError("Invalid member.");
      }

      return transaction(async tx=>{
        await authorize(tx,"manage",principal,organizationId);
        const [user]=await sql<{id:number}>(tx,"SELECT id FROM users WHERE id=?",[userId]);

        if (!user) {
          throw new WorkNotFoundError("Member must belong to the established workspace.");
        }

        await sql(tx,"INSERT INTO work_members (workspace_id,organization_id,user_id,role) VALUES (?,?,?,?)",[principal.workspaceId,organizationId,userId,role]);
        await record(tx,organizationId,"member.added",String(userId));
      });
    },
    async createProject(organizationId:string,name:string){
      const title=text(name);

      return transaction(async tx=>{
        await authorize(tx,"manage",principal,organizationId);
        const project=await WorkProject.create({ name: title }, { id: crypto.randomUUID(), ...organizationScope(organizationId) });

        await record(tx,organizationId,"project.created",project.id);

        return projectResource(project);
      });
    },
    async projects(organizationId:string){
      return transaction(async tx=>{
        await authorize(tx,"view",principal,organizationId);

        return (await WorkProject.where(organizationScope(organizationId)).get()).map(projectResource);
      });
    },
    async createTask(organizationId:string,projectId:string,title:string){
      const name=text(title);

      return transaction(async tx=>{
        await authorize(tx,"mutateTask",principal,organizationId);
        const project=await WorkProject.firstWhere({ id: projectId, ...organizationScope(organizationId) });

        if (!project) {
          throw new WorkNotFoundError("Project not found in this organization.");
        }

        const task=await WorkTask.create({ title: name, status: "open" }, { id: crypto.randomUUID(), project_id: project.id, ...organizationScope(organizationId) });

        await record(tx,organizationId,"task.created",task.id);

        return taskResource(task);
      });
    },
    async tasks(organizationId:string){
      return transaction(async tx=>{
        await authorize(tx,"view",principal,organizationId);

        return (await WorkTask.where(organizationScope(organizationId)).get()).map(taskResource);
      });
    },
    async completeTask(organizationId:string,taskId:string){
      return transaction(async tx=>{
        await authorize(tx,"mutateTask",principal,organizationId);
        const task=await WorkTask.where({ id: taskId, ...organizationScope(organizationId) }).lockForUpdate().first();

        if (!task) {
          throw new WorkNotFoundError("Task not found in this organization.");
        }

        await task.update({ status: "done" });
        await record(tx,organizationId,"task.completed",taskId);
      });
    },
  });
}

/** A real idempotent durable consumer; a worker can run outbox:work after commit. */
export const workTrackerListener=defineDurableListener({name:"work.notification",event:"work.changed",async handle(event,{database}){
  const payload=event.payload as {organizationId:string;action:string;entityId:string};

  await sql(database,"INSERT INTO work_notifications (event_id,workspace_id,organization_id,action,entity_id) VALUES (?,?,?,?,?)"+" ON CONFLICT (event_id) DO NOTHING",[event.id,event.workspaceId,payload.organizationId,payload.action,payload.entityId]);
}});
`;
}

export function renderWorkTrackerMigration(plan: Decisions): string {
	const statements = [
		'CREATE TABLE work_organizations (id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL, name VARCHAR(200) NOT NULL, UNIQUE (workspace_id,id))',
		"CREATE TABLE work_members (workspace_id INTEGER NOT NULL, organization_id VARCHAR(64) NOT NULL, user_id INTEGER NOT NULL, role VARCHAR(16) NOT NULL CHECK (role IN ('owner','member','viewer')), PRIMARY KEY (workspace_id,organization_id,user_id), FOREIGN KEY (workspace_id,organization_id) REFERENCES work_organizations(workspace_id,id))",
		'CREATE TABLE work_projects (id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL, organization_id VARCHAR(64) NOT NULL, name VARCHAR(200) NOT NULL, UNIQUE (workspace_id,organization_id,id), FOREIGN KEY (workspace_id,organization_id) REFERENCES work_organizations(workspace_id,id))',
		"CREATE TABLE work_tasks (id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL, organization_id VARCHAR(64) NOT NULL, project_id VARCHAR(64) NOT NULL, title VARCHAR(200) NOT NULL, status VARCHAR(16) NOT NULL CHECK (status IN ('open','done')), FOREIGN KEY (workspace_id,organization_id,project_id) REFERENCES work_projects(workspace_id,organization_id,id))",
		'CREATE TABLE work_audit (id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL, organization_id VARCHAR(64) NOT NULL, actor_id INTEGER NOT NULL, action VARCHAR(64) NOT NULL, entity_id VARCHAR(64) NOT NULL, created_at BIGINT NOT NULL)',
		'CREATE TABLE work_notifications (event_id VARCHAR(64) PRIMARY KEY, workspace_id INTEGER NOT NULL, organization_id VARCHAR(64) NOT NULL, action VARCHAR(64) NOT NULL, entity_id VARCHAR(64) NOT NULL)',
	];

	const tables = [
		'work_notifications',
		'work_audit',
		'work_tasks',
		'work_projects',
		'work_members',
		'work_organizations',
	];

	if (plan.workspaces) {
		for (const table of tables) {
			statements.push(
				`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
				`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
				`CREATE POLICY work_workspace_scope ON ${table} USING (workspace_id = app_current_workspace_id()) WITH CHECK (workspace_id = app_current_workspace_id())`,
			);
		}
	}

	return `import { defineMigration } from "@getstrata/framework/database";

export default defineMigration({
  name: "0007_work_tracker",

  async up(_schema, db) {
${statements.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`).join('\n')}
  },

  async down(_schema, db) {
${tables.map((table) => `    await db.unsafe("DROP TABLE ${table}");`).join('\n')}
  }
});
`;
}

export function renderWorkTrackerHttp() {
	const controller = `import type { ModuleServices } from "@getstrata/framework/application";
import { BadRequestError, NotFoundError } from "@getstrata/framework/errors";
import type { Context } from "@getstrata/framework/routes";
import { createWorkTracker, WorkValidationError, WorkNotFoundError, type WorkPublisher } from "../../domain/workTracker.ts";
import { readWorkFields } from "../requests/WorkRequest.ts";

function identity(context:Context){
  return {workspaceId:context.workspace.id,userId:context.user.id};
}

async function mutate(input:Record<string,unknown>,context:Context,publisher:WorkPublisher){
  try {
  const service=createWorkTracker(context.database,publisher,identity(context));

  const organization=String(input.organization??"");

  switch(input.action){
    case "organization":return await service.createOrganization(String(input.name??""));
    case "member":
      await service.addMember(organization,Number(input.userId),input.role as "member"|"viewer");

      return {ok:true};
    case "project":return await service.createProject(organization,String(input.name??""));
    case "task":return await service.createTask(organization,String(input.project??""),String(input.title??""));
    case "complete":
      await service.completeTask(organization,String(input.task??""));

      return {ok:true};
    default:throw new BadRequestError("Unknown work action.");
  }
  } catch(error){
    if (error instanceof WorkValidationError) {
      throw new BadRequestError(error.message);
    }

    if (error instanceof WorkNotFoundError) {
      throw new NotFoundError(error.message);
    }

    throw error;
  }
}

const json=(value:unknown)=>Response.json(value,{headers:{"cache-control":"private, no-store"}});

export class WorkTrackerController {
  protected readonly publisher: WorkPublisher;

  constructor(services: ModuleServices) {
    this.publisher = services.outbox;
  }

  async index(context: Context) {
    const service=createWorkTracker(context.database,this.publisher,identity(context));

    const organization=new URL(context.request.url).searchParams.get("organization");

    return json(organization?await service.tasks(organization):await service.organizations());
  }

  async store(context: Context) {
    return json(await mutate(await readWorkFields(context.request),context,this.publisher));
  }

  async storeFromPage(context: Context) {
        const {intent,...fields}=await readWorkFields(context.request);

        const input:Record<string,unknown>={...fields,action:intent};

        const result=await mutate(input,context,this.publisher);

        const organization=input.action==="organization"?(result as {id:string}).id:String(input.organization??"");

        return new Response(null,{status:303,headers:{location:"/work?organization="+encodeURIComponent(organization)}});
  }
}
`;

	const pageController = `import type { Context } from "@getstrata/framework/routes";
import { view } from "@getstrata/framework/routes";
import WorkPage from "../../../resources/js/pages/work.tsx";
import { createWorkTracker } from "../../domain/workTracker.ts";
import { WorkTrackerController } from "./WorkTrackerController.ts";

export class WorkPageController extends WorkTrackerController {
  async showPage(context: Context) {
    const service=createWorkTracker(context.database,this.publisher,{workspaceId:context.workspace.id,userId:context.user.id});

    const organization=new URL(context.request.url).searchParams.get("organization")??"";

    const organizations=await service.organizations();

    const tasks=organization?await service.tasks(organization):[];

    const projects=organization?await service.projects(organization):[];

    return view(WorkPage,{organization,organizations:[...organizations],projects:projects.map(({id,name})=>({id,name})),tasks:tasks.map(({id,title,status})=>({id,title,status}))},{layout:{title:"Work tracker"}});
  }
}
`;

	const page = `import { Form, useForm } from "@getstrata/framework/react";
import type { ReactNode } from "react";

interface WorkPageProps {
  organization: string;
  organizations: { id: string; name: string }[];
  projects: { id: string; name: string }[];
  tasks: { id: string; title: string; status: string }[];
}

function WorkForm({ fields, children }: { fields: Record<string, string>; children: ReactNode }) {
  const form = useForm("storeWork", fields);

  return (
    <Form form={form}>
      {Object.entries(fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {children}
    </Form>
  );
}

export default function WorkPage({ organization, organizations, projects, tasks }: WorkPageProps) {
  return (
    <main>
      <h1>Work tracker</h1>
      <nav>{organizations.map(({ id, name }) => <a key={id} href={"/work?organization=" + encodeURIComponent(id)}>{name}</a>)}</nav>
      <WorkForm fields={{ organization }}>
        <input name="name" required maxLength={200} placeholder="Organization name" />
        <button type="submit" name="intent" value="organization">Create organization</button>
      </WorkForm>
      {organization && (
        <>
          <h2>Projects</h2>
          <WorkForm fields={{ organization }}>
            <input name="name" required maxLength={200} placeholder="Project name" />
            <button type="submit" name="intent" value="project">Create project (owner)</button>
          </WorkForm>
          {projects.map((project) => (
            <section key={project.id}>
              <h3>{project.name}</h3>
              <WorkForm fields={{ organization, project: project.id }}>
                <input name="title" required maxLength={200} placeholder="Task title" />
                <button type="submit" name="intent" value="task">Create task</button>
              </WorkForm>
            </section>
          ))}
          <h2>Tasks</h2>
          <ul>
            {tasks.map((task) => (
              <li key={task.id}>
                {task.title} ({task.status})
                <WorkForm fields={{ organization, task: task.id }}>
                  <button type="submit" name="intent" value="complete">Complete task</button>
                </WorkForm>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
`;

	return {
		files: {
			'http/requests/WorkRequest.ts': renderWorkRequest(),
			'http/controllers/WorkTrackerController.ts': controller,
		},
		/** What an application with pages adds; paths are from its root. */
		pages: {
			'src/http/controllers/WorkPageController.ts': pageController,
			'resources/js/pages/work.tsx': page,
		},
		/** The entries each route file gains. */
		routes: {
			api: `  work: get("/work", [WorkTrackerController, "index"], { auth: "required", ability: "work:access" }),
  storeWork: post("/work", [WorkTrackerController, "store"], { auth: "required", ability: "work:access" }),
`,
			web: `  work: get("/work", [WorkPageController, "showPage"], { auth: "verified" }),
  storeWork: post("/work", [WorkPageController, "storeFromPage"], { auth: "verified" }),
`,
		},
	};
}

export function renderWorkTrackerGuide(): string {
	return `# Work tracker reference

Start the generated app and register or sign in through its selected authentication flow.
Cookie/server applications expose /work: create a workspace, create a project as its owner,
then create and complete tasks. Choose a workspace from the navigation to see its projects
and tasks. Forms include the same CSRF protection used by the starter's account forms.

The same domain is available at GET/POST /api/v1/work. Send the regular Bearer credential for
an API application, or the authenticated cookie and CSRF token for a cookie application.
GET without a workspace query lists the caller's organizations; GET with
?organization=<id> lists tasks after checking membership.

POST accepts JSON with one action:

| action | fields | allowed role |
| --- | --- | --- |
| organization | name | any authenticated workspace user; becomes owner |
| member | organization, userId, role (member or viewer) | owner |
| project | organization, name | owner |
| task | organization, project, title | owner or member |
| complete | organization, task | owner or member |

Viewers can list projects/tasks. Only existing users in the same workspace can be added.
The established request supplies the workspace and actor; payload fields cannot replace either.
The reference includes creation, listing and task completion, rather than full edit/delete CRUD.

Every accepted mutation commits a work_audit record and a standard SQL outbox event together.
Run bun run outbox:work to consume events through the included work.notification listener;
work_notifications records each event once even when the listener receives it again.
If audit or outbox persistence fails, the organization/project/task mutation rolls back.

PostgreSQL/RLS uses a restricted runtime role and adds RLS policies to every work table.
WorkProject and WorkTask share the owned transaction selected by DB.transaction. A model relation such as project.tasks() keeps reads on that transaction. Organization predicates and composite foreign keys enforce membership boundaries.
Schema commands use the migration connection; keep privileged credentials out of the runtime.
`;
}

function renderWorkRequest(): string {
	return `import { BadRequestError } from "@getstrata/framework/errors";

export async function readWorkFields(request:Request):Promise<Record<string,unknown>>{
  const content=request.headers.get("content-type")??"";

  if(content.includes("application/json")){
    const value:unknown=await request.json();

    if (!value||typeof value!=="object"||Array.isArray(value)) {
      throw new BadRequestError("Expected an object.");
    }

    return value as Record<string,unknown>;
  }

  return Object.fromEntries(await request.formData());
}
`;
}
