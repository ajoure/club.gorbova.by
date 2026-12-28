import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ session: null as any, rbac: vi.fn(), read: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ session: mock.session }) }));
vi.mock("@/hooks/useRbac", () => ({ useRbac: mock.rbac }));
vi.mock("@/lib/adminMfa", () => ({ readMfa: mock.read }));
vi.mock("./AdminMfaPanel", () => ({ AdminMfaPanel: () => <div>challenge panel</div> }));
import { AdminMfaGate } from "./AdminMfaGate";
function session(aal = "aal1", factors: any[] = [], id = "synthetic-user", revision = 1) {
  return { user: { id, factors }, access_token: `synthetic.${btoa(JSON.stringify({ aal, revision }))}.signature` };
}
const verified = [{id:"synthetic-factor",status:"verified",factor_type:"totp"}];
beforeEach(() => { vi.resetAllMocks(); mock.session = session(); mock.rbac.mockReturnValue({ loading: true }); mock.read.mockRejectedValue(new Error("unavailable")); });
it("renders a customer without factors immediately despite pending roles or unavailable factor API", () => {
  render(<AdminMfaGate>customer content</AdminMfaGate>);
  expect(screen.getByText("customer content")).toBeInTheDocument();
  expect(mock.rbac).not.toHaveBeenCalled(); expect(mock.read).not.toHaveBeenCalled();
});
it.each([{factors:[]},{factors:verified}])("keeps edited children mounted across token refresh: %j", ({factors}) => {
  let mounts=0,unmounts=0;
  function Editor(){const [value,setValue]=useState("");useEffect(()=>{mounts++;return()=>{unmounts++;}},[]);return <input aria-label="draft" value={value} onChange={event=>setValue(event.target.value)}/>}
  mock.session=session("aal2",factors);
  const view=render(<AdminMfaGate><Editor/></AdminMfaGate>);
  fireEvent.change(screen.getByLabelText("draft"),{target:{value:"unsaved draft"}});
  mock.session=session("aal2",factors,"synthetic-user",2);
  view.rerender(<AdminMfaGate><Editor/></AdminMfaGate>);
  expect(screen.getByLabelText("draft")).toHaveValue("unsaved draft");expect(mounts).toBe(1);expect(unmounts).toBe(0);
});
it("requires a code only for a verified factor below aal2",()=>{
 mock.session=session("aal1",verified);render(<AdminMfaGate>protected content</AdminMfaGate>);
 expect(screen.getByText("challenge panel")).toBeInTheDocument();expect(screen.queryByText("protected content")).toBeNull();
});
it("ignores pending enrollment",()=>{
 mock.session=session("aal1",[{...verified[0],status:"unverified"}]);render(<AdminMfaGate>content</AdminMfaGate>);expect(screen.getByText("content")).toBeInTheDocument();
});
it("closes when a refresh actually downgrades an enrolled session",()=>{
 mock.session=session("aal2",verified);const view=render(<AdminMfaGate>content</AdminMfaGate>);
 mock.session=session("aal1",verified,"synthetic-user",2);view.rerender(<AdminMfaGate>content</AdminMfaGate>);expect(screen.getByText("challenge panel")).toBeInTheDocument();
});
it("remounts the subtree when the user changes",()=>{
 let mounts=0;function Child(){useEffect(()=>{mounts++;},[]);return <span>content</span>}
 const view=render(<AdminMfaGate><Child/></AdminMfaGate>);mock.session=session("aal1",[],"another-synthetic-user");view.rerender(<AdminMfaGate><Child/></AdminMfaGate>);expect(mounts).toBe(2);
});
