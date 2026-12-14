import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  localSemanticEmbeddingProvider,
} from "@/lib/search/embeddings";

describe("semantic vector embeddings and conceptual similarity ranking", () => {
  it("ranks conceptually matching documents higher even with zero exact keyword overlap", async () => {
    const queryVec = await localSemanticEmbeddingProvider.embed(
      "cloud server hosting infrastructure"
    );
    const cloudDocVec = await localSemanticEmbeddingProvider.embed(
      "Supplier: Amazon Web Services | Item: EC2 compute cluster & S3 datacenter"
    );
    const utilityDocVec = await localSemanticEmbeddingProvider.embed(
      "Grid electricity power consumption 1450 kWh energy utility"
    );
    const diningDocVec = await localSemanticEmbeddingProvider.embed(
      "Executive team restaurant lunch catering beverage hospitality"
    );

    expect(queryVec).toHaveLength(256);
    const cloudSim = cosineSimilarity(queryVec, cloudDocVec);
    const utilitySim = cosineSimilarity(queryVec, utilityDocVec);
    const diningSim = cosineSimilarity(queryVec, diningDocVec);

    expect(cloudSim).toBeGreaterThan(0.35);
    expect(cloudSim).toBeGreaterThan(utilitySim + 0.2);
    expect(cloudSim).toBeGreaterThan(diningSim + 0.2);
  });

  it("handles OCR character noise via character n-gram hashing", async () => {
    const cleanVec = await localSemanticEmbeddingProvider.embed("Supplier: Metro Freight Logistics");
    const noisyOcrVec = await localSemanticEmbeddingProvider.embed("Suplier: Metr0 Fr3ight Logistcs");
    const unrelatedVec = await localSemanticEmbeddingProvider.embed("Dental healthcare clinic benefit");

    expect(cosineSimilarity(cleanVec, noisyOcrVec)).toBeGreaterThan(
      cosineSimilarity(cleanVec, unrelatedVec) + 0.25
    );
  });
});
