import useSWR from "swr";
import { Fragment, memo, useCallback, useEffect, useState, useRef } from 'react'
import { Dialog, Transition } from '@headlessui/react'
import {
  XMarkIcon,
  ChevronDoubleLeftIcon,
} from '@heroicons/react/24/outline'
import Editor from './editor';
import SignIn from "./SignIn";
import { loadTasks, getAccessToken } from '../utils/swr/fetchers';
import { isNonEmptyString } from "../utils";
import useGraffiticodeAuth from "@graffiticode/auth-react";
import { FormIFrame } from "./FormIFrame";
import { FormReact } from "./FormReact";
import { VerifiedFormFrame } from "./VerifiedFormFrame";
import { usePublicConfig } from "../lib/public-config";
import type { PreviewInspection } from "../hooks/use-preview-snapshot";
import { useAccountAccess } from "../hooks/use-account-access";
import { useSoftwareFrames } from "../hooks/use-software-frames";
//const reactForms = ["0002"];
const reactForms = [];

interface FormViewProps {
  lang: any;
  id: any;
  setData?: any;
  setNewTask?: any;
  className?: any;
  height?: any;
  // The item's connection: the view shows its stored result through it.
  connectionId?: string | null;
  // The preview's State inspector: the form mounts once its origin is known.
  inspection?: PreviewInspection | null;
  // The previewed item: an L0189 form's frame panels reach its frame records
  // through the host (hooks/use-software-frames). Only under inspection.
  itemId?: string | null;
}

export default function FormView({ lang, id, setData, setNewTask, className, height, connectionId = null, inspection = null, itemId = null }: FormViewProps) {
  const [open, setOpen] = useState(true);
  const [task, setTask] = useState();
  const [dataId, setDataId] = useState();
  const { user } = useGraffiticodeAuth();
  const apiHost = usePublicConfig().hosts.api;
  const { isValidating, isLoading, data: accessToken, error: tokenError } = useSWR(
    user && { user } || null,
    getAccessToken,
  );
  const { isFree } = useAccountAccess();
  const frameHost = useSoftwareFrames({ user: inspection ? user : null, lang, itemId, taskId: id, writable: !isFree });
  if (!user) {
    return (
      <div className="flex flex-col items-center justify-center h-[calc(100vh-100px)]">
        <SignIn
          label="Sign in to continue"
        />
        <p className="mt-4 text-sm text-gray-600 text-center max-w-sm">
          New here? Create a free account by signing in with an Ethereum wallet. No blockchain fees required.
        </p>
      </div>
    );
  }

  const { uid } = user;

  const Form = reactForms.includes(lang) && FormReact || FormIFrame;
  const form = (formInspection = null, formFrameHost = null) => (
    <Form
      accessToken={accessToken}
      lang={lang}
      id={id}
      data={{}}
      setData={setData}
      className={className || "w-full h-full"}
      height={height || "100%"}
      user={user}
      onFocus={() => {}}
      connectionId={connectionId}
      inspection={formInspection}
      frameHost={formFrameHost}
    />
  );
  if (!inspection) {
    return <div className="h-full w-full">{form()}</div>;
  }
  return (
    <div className="h-full w-full">
      <VerifiedFormFrame
        apiHost={apiHost}
        accessToken={accessToken}
        // Settled once, and never unsettled by a revalidation: that would
        // unmount the running form.
        tokenSettled={accessToken !== undefined || !!tokenError}
        uid={uid}
        lang={lang}
        id={id}
        connectionId={connectionId}
        inspection={inspection}
      >
        {(origin) => form({ contextKey: inspection.contextKey, origin, onMessage: inspection.onMessage, onFrame: inspection.onFrame }, frameHost)}
      </VerifiedFormFrame>
    </div>
  );
}
