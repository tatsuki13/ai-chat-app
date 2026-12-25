import DataViewer from "./viewer";
export default async function Page({ params }: { params: Promise<{ sessionId: string }> }) { return <DataViewer sessionId={(await params).sessionId} />; }
