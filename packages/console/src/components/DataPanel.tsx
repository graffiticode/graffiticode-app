import React, { useState, useEffect, forwardRef } from 'react';
import { useItemData } from '../hooks/use-item-data';
import { requestFailureOf, type RequestFailure } from "@graffiticode-app/core/lib/compile-problems";
import { ProblemBanner } from "./ProblemBanner";
import { Form } from "@graffiticode/l0012";

const isNullOrEmptyObject = (obj) => !obj || Object.keys(obj).length === 0;

export const DataPanel = forwardRef(function DataPanel({
  id,
  user,
  onDataChange,
  onRequestFailure,
  // Tests only: the fetch and the automatic-retry interval.
  fetchData,
  retryInterval,
}: any, ref: any) {
  const [ data, setData ] = useState({});

  const { data: fetchedData, error, isLoading, mutate } = useItemData({ user, id }, { ...(fetchData ? { fetch: fetchData } : {}), ...(retryInterval ? { retryInterval } : {}) });

  // Error handling 3d: a failed request is said explicitly, even while the
  // data loaded before it stays on screen; the editor shows it too.
  const requestFailure: RequestFailure | null = error ? requestFailureOf(error) : null;
  const retry = React.useCallback(() => { mutate(); }, [mutate]);
  useEffect(() => {
    onRequestFailure?.(requestFailure, retry);
  }, [error]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (fetchedData) {
      setData(fetchedData);
      onDataChange?.(fetchedData);
    }
  }, [fetchedData]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full p-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  const banner = <ProblemBanner requestFailure={requestFailure} showingEarlierData={!isNullOrEmptyObject(data)} onRetry={retry} />;
  return (
    isNullOrEmptyObject(data) &&
      <div className="h-full bg-white">{banner}</div> ||
      <div className="h-full bg-white">
        {banner}
        <div ref={ref} className="p-4">
          <Form
            state={{
              apply: () => {},
              data
            }}
          />
        </div>
      </div>
  );
})
