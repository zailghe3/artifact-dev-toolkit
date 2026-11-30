import { ContentFailure } from "@/components/ContentFailure";
import { apiErrorMessage, readApiFailure } from "@/lib/api-request";
import { workflowError } from "@/lib/workflow-http";

export async function AsyncContent<T>({ data, failure, children }: {
  data: Promise<T>;
  failure: string;
  children: (value: T) => React.ReactNode;
}) {
  let value: T;
  try {
    value = await data;
  } catch (error) {
    const diagnostic = await readApiFailure(workflowError(error), false);
    return <ContentFailure title={failure} detail={apiErrorMessage(diagnostic, failure)} />;
  }
  return children(value);
}
