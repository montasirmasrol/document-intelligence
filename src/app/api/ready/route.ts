import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { storageHealthCheck } from "@/lib/storage";
export async function GET() { try { await db.query("SELECT 1"); await storageHealthCheck(); return NextResponse.json({ ready: true }); } catch { return NextResponse.json({ ready:false, error:{code:"NOT_READY",message:"Database or storage is unavailable"} },{status:503}); } }

