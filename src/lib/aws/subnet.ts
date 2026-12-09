import {

  EC2Client,
  DescribeSubnetsCommand,
  Subnet

} from "@aws-sdk/client-ec2";

import {

  formatAwsTags

} from "./tags";

import type {

  AWSAccount

} from "./accounts";

export async function getAWSSubnetInventory(

  account: AWSAccount

) {

  const credentials = {

    accessKeyId:
      account.accessKeyId,

    secretAccessKey:
      account.secretAccessKey

  };

  const client =
    new EC2Client({

      region: account.region,
      credentials

    });

  // DescribeSubnets pagina (hasta 200 por página): recorrer el NextToken.

  const subnets: Subnet[] = [];

  let subnetNextToken:
    string | undefined;

  do {

    const data =
      await client.send(

        new DescribeSubnetsCommand({

          NextToken: subnetNextToken

        })

      );

    subnets.push(

      ...(data.Subnets || [])

    );

    subnetNextToken =
      data.NextToken;

  } while (subnetNextToken);

  return subnets.map((subnet) => {

    const id =
      subnet.SubnetId || "";

    return {

      uniqueKey:
        `AWS-${account.id}-Subnet-${id}`,

      provider:
        "AWS",

      accountName:
        account.name,

      accountId:
        account.id,

      service:
        "Subnet",

      name:
        subnet.Tags?.find(

          (t) => t.Key === "Name"

        )?.Value || "N/A",

      operatingSystem:
        "N/A",

      id,

      host:
        subnet.CidrBlock || "N/A",

      status:
        subnet.State || "UNKNOWN",

      tags:
        formatAwsTags(
          subnet.Tags
        )

    };

  });

}