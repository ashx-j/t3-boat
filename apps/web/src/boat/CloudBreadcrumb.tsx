import { useGT } from "gt-react";
import { CloudIcon } from "lucide-react";

import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";

/** Says in a thread's header that the thread runs on a VM. */
export function CloudBreadcrumb() {
  const gt = useGT();
  return (
    <>
      <WorkspaceBreadcrumbSeparator>
        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbSeparator>
      <WorkspaceBreadcrumbItem className="shrink-0 gap-1.5 text-muted-foreground">
        <CloudIcon aria-hidden className="size-3.5" />
        <WorkspaceBreadcrumbText>{gt`Cloud`}</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbItem>
    </>
  );
}
