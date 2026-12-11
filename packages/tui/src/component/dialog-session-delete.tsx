import { DialogConfirm } from "../ui/dialog-confirm"
import { type DialogContext } from "../ui/dialog"
import { useClient } from "../context/client"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

export function DialogSessionDelete(props: { sessionID: string; title?: string }) {
  const client = useClient()
  const toast = useToast()

  return (
    <DialogConfirm
      title="Delete session"
      message={
        props.title
          ? `Are you sure you want to delete "${props.title}"? This will stop execution and remove the session.`
          : "Are you sure you want to delete this session? This will stop execution and remove the session."
      }
      label={{ confirm: "delete", cancel: "cancel" }}
      onConfirm={() => {
        void client.api.session
          .remove({ sessionID: props.sessionID })
          .catch((error) =>
            toast.show({
              message: `Failed to delete session: ${errorMessage(error)}`,
              variant: "error",
              duration: 5000,
            }),
          )
      }}
    />
  )
}

DialogSessionDelete.show = (dialog: DialogContext, sessionID: string, title?: string) =>
  dialog.replace(() => <DialogSessionDelete sessionID={sessionID} title={title} />)
