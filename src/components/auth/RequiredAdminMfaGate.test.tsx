import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useContext } from "react";
const mock=vi.hoisted(()=>({rpc:vi.fn()}));
vi.mock("@/contexts/AuthContext",()=>({useAuth:()=>({session:{access_token:"synthetic-token"},signOut:vi.fn()})}));
vi.mock("@/integrations/supabase/client",()=>({supabase:{rpc:mock.rpc}}));
vi.mock("./AdminMfaPanel",()=>({AdminMfaPanel:()=> <p>trusted challenge</p>}));
import { RequiredAdminMfaGate } from "./RequiredAdminMfaGate";
import { MfaRecoveryContext } from "./MfaRecoveryContext";
function Content(){const recovery=useContext(MfaRecoveryContext);return <p>{recovery?"recovery content":"ordinary content"}</p>}
beforeEach(()=>vi.resetAllMocks());
it("unblocks ordinary users without an MFA requirement",async()=>{
 mock.rpc.mockResolvedValue({data:{allowed:true,required:false,recovery:false},error:null});render(<RequiredAdminMfaGate><Content/></RequiredAdminMfaGate>);
 expect(await screen.findByText("ordinary content")).toBeInTheDocument();
});
it("never renders protected children on an untrusted status",async()=>{
 mock.rpc.mockResolvedValue({data:{allowed:false,required:true},error:null});render(<RequiredAdminMfaGate><Content/></RequiredAdminMfaGate>);
 expect(await screen.findByText("trusted challenge")).toBeInTheDocument();expect(screen.queryByText("ordinary content")).toBeNull();
});
it("fails closed when the status cannot be read",async()=>{
 mock.rpc.mockResolvedValue({data:null,error:{}});render(<RequiredAdminMfaGate><Content/></RequiredAdminMfaGate>);
 expect(await screen.findByRole("alert")).toBeInTheDocument();expect(screen.queryByText("ordinary content")).toBeNull();
});
it("propagates an explicit operator rollback to the voluntary challenge boundary",async()=>{
 mock.rpc.mockResolvedValue({data:{allowed:true,required:false,recovery:true},error:null});render(<RequiredAdminMfaGate><Content/></RequiredAdminMfaGate>);
 expect(await screen.findByText("recovery content")).toBeInTheDocument();expect(screen.queryByText("trusted challenge")).toBeNull();
});
